/**
 * Seekable progressive FEE (FRC-0120) streaming engine for browser apps.
 *
 * Ports the core streaming optimizations from Haven Songbook:
 *  1. Demand-prioritized HTTP Range reads with an aligned block cache (`HttpRangeSource`).
 *  2. O(1) CARv1 fast index from head + tail (`CarIndexSource`), normalizing
 *     CIDv1-form dag-pb PBLink.Hash bytes so tail-moov MP4s and audio seek
 *     without downloading the whole piece.
 *  3. Shared `FeeStreamingSession` that parses the FEE header once and caches
 *     the unwrapped CEK across all Range requests / seeks.
 *  4. Service Worker `/__fee_stream/<sessionId>` bridge so native `<audio>`
 *     and `<video>` elements stream and seek with `206 Partial Content`.
 */

import * as fee from 'filecoin-encryption-envelope';
import type { ChunkedEnvelopeParams, RandomAccessSource } from 'filecoin-encryption-envelope';
import { isFeeEnvelope } from './fee';

// ── HTTP Range RandomAccessSource with aligned block cache ──────────────

const HTTP_BLOCK_SIZE = 256 * 1024; // 256 KiB aligned fetch blocks
const HTTP_MAX_CACHED_BLOCKS = 24; // 6 MiB LRU cache per session

/** Bound a fetch that has no caller signal (SW range reads, probes) so a
 * blackholed gateway cannot hang playback setup forever. */
function boundedSignal(signal: AbortSignal | undefined, ms: number): AbortSignal | undefined {
  const timeout = typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(ms) : undefined;
  if (!timeout) return signal;
  if (!signal) return timeout;
  return typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : timeout;
}

export class HttpRangeSource implements RandomAccessSource {
  readonly size: number;
  private readonly url: string;
  private readonly headers: Record<string, string>;
  private readonly blockCache = new Map<number, Uint8Array>();

  constructor(url: string, size: number, headers: Record<string, string> = {}) {
    this.url = url;
    this.size = size;
    this.headers = headers;
  }

  /** Probe a URL for HTTP Range support and exact byte length. */
  static async probe(
    url: string,
    headers: Record<string, string> = {},
    signal?: AbortSignal,
  ): Promise<HttpRangeSource | null> {
    try {
      // Single-byte Range probe works even on gateways that omit Accept-Ranges on HEAD
      const resp = await fetch(url, {
        headers: { ...headers, Range: 'bytes=0-0' },
        signal: boundedSignal(signal, 10_000),
      });
      if (resp.status !== 206) return null;
      const cr = resp.headers.get('content-range');
      if (!cr) return null;
      const match = /\/(\d+)$/.exec(cr.trim());
      if (!match) return null;
      const total = Number(match[1]);
      if (!Number.isFinite(total) || total <= 0) return null;
      // Drain the 1-byte body to release the connection cleanly
      await resp.arrayBuffer().catch(() => undefined);
      return new HttpRangeSource(url, total, headers);
    } catch {
      return null;
    }
  }

  async readBytes(offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array> {
    if (length <= 0 || offset >= this.size) return new Uint8Array(0);
    const clampedLen = Math.min(length, this.size - offset);
    const out = new Uint8Array(clampedLen);
    let written = 0;
    let cursor = offset;

    while (written < clampedLen) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const blockIdx = Math.floor(cursor / HTTP_BLOCK_SIZE);
      const blockStart = blockIdx * HTTP_BLOCK_SIZE;
      const block = await this.getBlock(blockIdx, blockStart, signal);
      const inBlockOffset = cursor - blockStart;
      const take = Math.min(clampedLen - written, block.byteLength - inBlockOffset);
      if (take <= 0) break;
      out.set(block.subarray(inBlockOffset, inBlockOffset + take), written);
      written += take;
      cursor += take;
    }
    return written === clampedLen ? out : out.subarray(0, written);
  }

  private async getBlock(blockIdx: number, blockStart: number, signal?: AbortSignal): Promise<Uint8Array> {
    const cached = this.blockCache.get(blockIdx);
    if (cached) {
      // Refresh LRU order
      this.blockCache.delete(blockIdx);
      this.blockCache.set(blockIdx, cached);
      return cached;
    }
    const blockEnd = Math.min(this.size - 1, blockStart + HTTP_BLOCK_SIZE - 1);
    const resp = await fetch(this.url, {
      headers: { ...this.headers, Range: `bytes=${blockStart}-${blockEnd}` },
      signal: boundedSignal(signal, 30_000),
    });
    if (resp.status !== 206 && resp.status !== 200) {
      throw new Error(`HTTP ${resp.status} reading range ${blockStart}-${blockEnd}`);
    }
    const buf = new Uint8Array(await resp.arrayBuffer());
    if (resp.status === 200) {
      // Server ignored the Range header and sent the whole body: only
      // block 0 is addressable from it, and the whole body must never be
      // cached as a "block". Later blocks fail so callers fall back to a
      // plain full download instead of assembling corrupt bytes.
      if (blockStart !== 0) {
        throw new Error(`HTTP 200 instead of 206 reading range ${blockStart}-${blockEnd}`);
      }
      return buf.slice(0, blockEnd - blockStart + 1);
    }
    const bytes = buf.length > blockEnd - blockStart + 1 ? buf.slice(0, blockEnd - blockStart + 1) : buf;
    this.blockCache.set(blockIdx, bytes);
    while (this.blockCache.size > HTTP_MAX_CACHED_BLOCKS) {
      const oldest = this.blockCache.keys().next().value;
      if (oldest !== undefined) this.blockCache.delete(oldest);
    }
    return bytes;
  }

  async openRange(offset: number, length: number, signal?: AbortSignal): Promise<ReadableStream<Uint8Array>> {
    const data = await this.readBytes(offset, length, signal);
    return new ReadableStream<Uint8Array>({
      start(controller) {
        if (data.byteLength > 0) controller.enqueue(data);
        controller.close();
      },
    });
  }

  clearCache(): void {
    this.blockCache.clear();
  }
}

// ── O(1) CARv1 Fast Index (ported from Songbook FeeDataSource.kt) ───────

interface CarExtent {
  logicalStart: number;
  fileStart: number;
  length: number;
}

interface CidInfo {
  codec: number;
  length: number;
  multihash: Uint8Array;
}

const RAW_CODEC = 0x55;
const DAG_PB_CODEC = 0x70;
const CAR_HEAD_BYTES = 4096;
const CAR_MAX_TAIL_WINDOW = 16 * 1024 * 1024;

function readVarint(data: Uint8Array, offset: number): [number, number] | null {
  let value = 0;
  let shift = 0;
  let pos = offset;
  while (pos < data.length && pos - offset < 8) {
    const b = data[pos++]!;
    value += (b & 0x7f) * 2 ** shift;
    if ((b & 0x80) === 0) return [value, pos];
    shift += 7;
  }
  return null;
}

function varintLength(value: number): number {
  let v = value;
  let n = 1;
  while (v >= 0x80) {
    v = Math.floor(v / 128);
    n++;
  }
  return n;
}

function parseCidBytes(data: Uint8Array, offset: number): CidInfo | null {
  const v = readVarint(data, offset);
  if (!v || v[0] !== 1) return null;
  const c = readVarint(data, v[1]);
  if (!c) return null;
  const mhCode = readVarint(data, c[1]);
  if (!mhCode) return null;
  const dLen = readVarint(data, mhCode[1]);
  if (!dLen || dLen[0] <= 0 || dLen[0] > 128 || data.length - dLen[1] < dLen[0]) return null;
  const end = dLen[1] + dLen[0];
  return { codec: c[0], length: end - offset, multihash: data.subarray(c[1], end) };
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function toHex(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += bytes[i]!.toString(16).padStart(2, '0');
  return s;
}

async function sha256Multihash(payload: Uint8Array): Promise<Uint8Array> {
  const buf = new ArrayBuffer(payload.byteLength);
  new Uint8Array(buf).set(payload);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
  const out = new Uint8Array(2 + digest.length);
  out[0] = 0x12; // sha2-256
  out[1] = digest.length;
  out.set(digest, 2);
  return out;
}

function containsCarVersion1(header: Uint8Array): boolean {
  // CBOR map containing text key "version" followed by uint 1
  const needle = new TextEncoder().encode('version');
  outer: for (let i = 0; i + needle.length + 1 <= header.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (header[i + j] !== needle[j]) continue outer;
    }
    if (header[i + needle.length] === 0x01) return true;
  }
  return false;
}

interface DagPbLink {
  hash: Uint8Array;
  tsize: number | null;
}

function parseDagPbLinks(node: Uint8Array): DagPbLink[] | null {
  const out: DagPbLink[] = [];
  let pos = 0;
  while (pos < node.length) {
    const tagRes = readVarint(node, pos);
    if (!tagRes) return null;
    const [tag, afterTag] = tagRes;
    pos = afterTag;
    const field = tag >>> 3;
    const wire = tag & 0x07;
    if (wire === 0) {
      const v = readVarint(node, pos);
      if (!v) return null;
      pos = v[1];
    } else if (wire === 1) {
      pos += 8;
    } else if (wire === 5) {
      pos += 4;
    } else if (wire === 2) {
      const lenRes = readVarint(node, pos);
      if (!lenRes) return null;
      const [len, start] = lenRes;
      if (len < 0 || start + len > node.length) return null;
      const end = start + len;
      if (field === 2) {
        let hash: Uint8Array | null = null;
        let tsize: number | null = null;
        let q = start;
        while (q < end) {
          const lt = readVarint(node, q);
          if (!lt) return null;
          q = lt[1];
          const lwire = lt[0] & 0x07;
          const lfield = lt[0] >>> 3;
          if (lwire === 0) {
            const v = readVarint(node, q);
            if (!v) return null;
            if (lfield === 3) tsize = v[0];
            q = v[1];
          } else if (lwire === 1) {
            q += 8;
          } else if (lwire === 5) {
            q += 4;
          } else if (lwire === 2) {
            const ll = readVarint(node, q);
            if (!ll || ll[0] < 0 || ll[1] + ll[0] > end) return null;
            if (lfield === 1) {
              const raw = node.subarray(ll[1], ll[1] + ll[0]);
              // Normalize CIDv1-form PBLink.Hash (Helia/@ipld/dag-pb) to bare multihash
              hash = parseCidBytes(raw, 0)?.multihash ?? raw;
            }
            q = ll[1] + ll[0];
          } else {
            return null;
          }
          if (q > end) return null;
        }
        if (!hash) return null;
        out.push({ hash, tsize });
      }
      pos = end;
    } else {
      return null;
    }
    if (pos > node.length) return null;
  }
  return out;
}

function flattenUnixFsLeaves(
  rootPayload: Uint8Array,
  nodesByHash: Map<string, Uint8Array>,
  depth = 0,
): DagPbLink[] | null {
  if (depth > 8) return null;
  const links = parseDagPbLinks(rootPayload);
  if (!links || links.length === 0) return null;
  const leaves: DagPbLink[] = [];
  for (const link of links) {
    const child = nodesByHash.get(toHex(link.hash));
    if (child) {
      const sub = flattenUnixFsLeaves(child, nodesByHash, depth + 1);
      if (!sub) return null;
      leaves.push(...sub);
    } else {
      leaves.push(link);
    }
  }
  return leaves;
}

/**
 * Attempts O(1) CARv1 indexing from head + tail. Returns `CarExtent[]` if the
 * underlying source is a CARv1 container wrapping a FEE blob, or `null` if it
 * is already a raw FEE envelope (or non-standard).
 */
async function tryIndexCarV1(source: HttpRangeSource, signal?: AbortSignal): Promise<CarExtent[] | null> {
  const total = source.size;
  if (total <= 16) return null;
  const head = await source.readBytes(0, Math.min(total, CAR_HEAD_BYTES), signal);
  // Raw FEE envelope: skip CAR indexing immediately
  if (isFeeEnvelope(head)) return null;

  const hLenRes = readVarint(head, 0);
  if (!hLenRes) return null;
  const [headerLen, headerStart] = hLenRes;
  if (headerLen <= 0 || headerLen > CAR_HEAD_BYTES || headerStart + headerLen > head.length) return null;
  const header = head.subarray(headerStart, headerStart + headerLen);
  if (!containsCarVersion1(header)) return null;

  const firstFramePos = headerStart + headerLen;
  if (firstFramePos >= total) return null;

  const firstHead = await source.readBytes(firstFramePos, Math.min(256, total - firstFramePos), signal);
  const fLenRes = readVarint(firstHead, 0);
  if (!fLenRes) return null;
  const [firstFrameLen, firstCidStart] = fLenRes;
  const firstCid = parseCidBytes(firstHead, firstCidStart);
  if (!firstCid) return null;
  const firstPayloadStart = firstFramePos + firstCidStart + firstCid.length;
  const firstPayloadLen = firstFrameLen - firstCid.length;
  if (firstPayloadLen < 0) return null;

  // Single-block CARv1 fast path
  if (firstCid.codec === RAW_CODEC && firstPayloadStart + firstPayloadLen === total) {
    return [{ logicalStart: 0, fileStart: firstPayloadStart, length: firstPayloadLen }];
  }

  // Multi-block UnixFS O(1) tail-root fast path
  let window = Math.min(total - firstFramePos, 1024 * 1024);
  while (window <= CAR_MAX_TAIL_WINDOW) {
    const tailStart = total - window;
    const tail = await source.readBytes(tailStart, window, signal);
    const dagPbFrames: Array<{ frameStart: number; frameEnd: number; payload: Uint8Array }> = [];
    const nodesByHash = new Map<string, Uint8Array>();

    for (let i = 0; i < tail.length; i++) {
      const fl = readVarint(tail, i);
      if (!fl) continue;
      const [frameLen, cidStartRel] = fl;
      const cid = parseCidBytes(tail, cidStartRel);
      if (!cid || cid.codec !== DAG_PB_CODEC) continue;
      const payloadStartAbs = tailStart + cidStartRel + cid.length;
      const payloadLen = frameLen - cid.length;
      if (payloadLen <= 0 || payloadStartAbs + payloadLen > total) continue;
      const payload = tail.subarray(payloadStartAbs - tailStart, payloadStartAbs - tailStart + payloadLen);
      dagPbFrames.push({
        frameStart: tailStart + i,
        frameEnd: tailStart + cidStartRel + frameLen,
        payload,
      });
      const mh = await sha256Multihash(payload);
      nodesByHash.set(toHex(mh), payload);
    }

    // Try trailing dag-pb frames as root
    for (let r = dagPbFrames.length - 1; r >= 0; r--) {
      const root = dagPbFrames[r]!;
      if (root.frameEnd !== total) continue;
      const leaves = flattenUnixFsLeaves(root.payload, nodesByHash);
      if (!leaves || leaves.length === 0) continue;
      if (!bytesEqual(leaves[0]!.hash, firstCid.multihash)) continue;

      const extents: CarExtent[] = [];
      let filePos = firstFramePos;
      let logicalPos = 0;
      let valid = true;
      for (const leaf of leaves) {
        if (leaf.tsize === null || leaf.tsize < 0) {
          valid = false;
          break;
        }
        const frameLen = firstCid.length + leaf.tsize;
        const payloadStart = filePos + varintLength(frameLen) + firstCid.length;
        extents.push({ logicalStart: logicalPos, fileStart: payloadStart, length: leaf.tsize });
        filePos = payloadStart + leaf.tsize;
        logicalPos += leaf.tsize;
      }
      if (valid && filePos <= root.frameStart) {
        return extents;
      }
    }

    if (window >= total - firstFramePos) break;
    window = Math.min(total - firstFramePos, window * 4);
  }
  return null;
}

/** RandomAccessSource over logical FEE bytes stored inside a CARv1 piece. */
class CarExtentSource implements RandomAccessSource {
  readonly size: number;
  private readonly backing: HttpRangeSource;
  private readonly extents: CarExtent[];

  constructor(backing: HttpRangeSource, extents: CarExtent[]) {
    this.backing = backing;
    this.extents = extents;
    const last = extents[extents.length - 1];
    this.size = last ? last.logicalStart + last.length : 0;
  }

  async openRange(offset: number, length: number, signal?: AbortSignal): Promise<ReadableStream<Uint8Array>> {
    const clampedLen = Math.min(length, Math.max(0, this.size - offset));
    if (clampedLen <= 0) {
      return new ReadableStream<Uint8Array>({ start(c) { c.close(); } });
    }
    const out = new Uint8Array(clampedLen);
    let written = 0;
    let logicalPos = offset;

    // Binary search for starting extent
    let lo = 0;
    let hi = this.extents.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if (this.extents[mid]!.logicalStart <= logicalPos) lo = mid;
      else hi = mid - 1;
    }

    for (let idx = lo; idx < this.extents.length && written < clampedLen; idx++) {
      const ext = this.extents[idx]!;
      if (logicalPos >= ext.logicalStart + ext.length) continue;
      const inExtOffset = logicalPos - ext.logicalStart;
      const take = Math.min(clampedLen - written, ext.length - inExtOffset);
      const chunk = await this.backing.readBytes(ext.fileStart + inExtOffset, take, signal);
      out.set(chunk, written);
      written += chunk.byteLength;
      logicalPos += chunk.byteLength;
    }

    return new ReadableStream<Uint8Array>({
      start(controller) {
        if (written > 0) controller.enqueue(written === clampedLen ? out : out.subarray(0, written));
        controller.close();
      },
    });
  }
}

// ── Shared FeeStreamingSession (parsed header + once-unwrapped CEK) ─────

async function collectStream(stream: ReadableStream<Uint8Array>, signal?: AbortSignal): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = stream.getReader();
  try {
    for (;;) {
      if (signal?.aborted) {
        await reader.cancel();
        throw new DOMException('Aborted', 'AbortError');
      }
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.length;
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

export class FeeStreamingSession {
  readonly id: string;
  readonly mimeType: string;
  readonly totalPlaintextLength: number;
  private readonly httpSource: HttpRangeSource;
  private readonly feeSource: RandomAccessSource;
  private readonly params: ChunkedEnvelopeParams;
  private readonly cachedCek: Uint8Array;
  private closed = false;

  private constructor(
    id: string,
    mimeType: string,
    totalPlaintextLength: number,
    httpSource: HttpRangeSource,
    feeSource: RandomAccessSource,
    params: ChunkedEnvelopeParams,
    cachedCek: Uint8Array,
  ) {
    this.id = id;
    this.mimeType = mimeType;
    this.totalPlaintextLength = totalPlaintextLength;
    this.httpSource = httpSource;
    this.feeSource = feeSource;
    this.params = params;
    this.cachedCek = cachedCek;
  }

  /**
   * Opens a seekable FEE streaming session:
   *  - Probes HTTP Range support
   *  - O(1) CARv1 fast-indexes if wrapped in a CAR
   *  - Parses the FEE header once
   *  - Unwraps the CEK once via A256KW
   */
  static async open(opts: {
    url: string;
    headers?: Record<string, string>;
    kek: Uint8Array;
    mimeType: string;
    signal?: AbortSignal;
  }): Promise<FeeStreamingSession | null> {
    const httpSource = await HttpRangeSource.probe(opts.url, opts.headers, opts.signal);
    if (!httpSource) return null;

    const carExtents = await tryIndexCarV1(httpSource, opts.signal);
    const feeSource: RandomAccessSource = carExtents ? new CarExtentSource(httpSource, carExtents) : httpSource;

    const info = await fee.parse(feeSource, { signal: opts.signal });
    if (info.scheme !== 'chunked') return null;

    // Unwrap CEK once and cache it for all subsequent range reads
    const baseUnwrapper = await fee.recipients.createA256KWUnwrapper([{ kek: opts.kek }]);
    const unwrappedCek = await baseUnwrapper(info.recipients);
    if (!unwrappedCek) {
      throw new Error('FEE streaming: failed to unwrap CEK with provided KEK');
    }

    // Determine exact total plaintext length (from header or a 1-byte probe)
    let totalLen = info.params.plaintextLength;
    if (totalLen === undefined) {
      const probe = await fee.decryptRange(feeSource, unwrappedCek, { offset: 0, length: 1 }, {
        params: info.params,
        signal: opts.signal,
      });
      totalLen = probe.totalPlaintextLength;
      await probe.stream.cancel().catch(() => undefined);
    }

    const id = `fee-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    return new FeeStreamingSession(id, opts.mimeType, totalLen, httpSource, feeSource, info.params, unwrappedCek);
  }

  /** Decrypts `[start, end)` in O(chunk_size) using the cached header + CEK. */
  async readRange(start: number, end: number, signal?: AbortSignal): Promise<Uint8Array> {
    if (this.closed) throw new Error('FeeStreamingSession is closed');
    const clampedEnd = Math.min(end, this.totalPlaintextLength);
    if (start >= clampedEnd) return new Uint8Array(0);
    const res = await fee.decryptRange(
      this.feeSource,
      this.cachedCek,
      { offset: start, length: clampedEnd - start },
      { params: this.params, signal },
    );
    return collectStream(res.stream, signal);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.cachedCek.fill(0);
    this.httpSource.clearCache();
  }
}

// ── Service Worker registration & session registry ──────────────────────

const activeSessions = new Map<string, FeeStreamingSession>();
let swReadyPromise: Promise<boolean> | null = null;
let messageListenerAttached = false;

function ensureMessageListener(): void {
  if (messageListenerAttached || typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  messageListenerAttached = true;
  navigator.serviceWorker.addEventListener('message', async (event: MessageEvent) => {
    const port = event.ports[0];
    const data = event.data as { type?: string; sessionId?: string; start?: number; end?: number } | undefined;
    if (!port || !data?.sessionId) return;
    const session = activeSessions.get(data.sessionId);
    if (!session) {
      port.postMessage({ error: `Unknown FEE stream session: ${data.sessionId}` });
      return;
    }
    try {
      if (data.type === 'FEE_STREAM_META') {
        port.postMessage({
          totalLength: session.totalPlaintextLength,
          mimeType: session.mimeType,
        });
      } else if (data.type === 'FEE_STREAM_RANGE') {
        const bytes = await session.readRange(data.start ?? 0, data.end ?? session.totalPlaintextLength);
        const copy = new ArrayBuffer(bytes.byteLength);
        new Uint8Array(copy).set(bytes);
        port.postMessage({ buffer: copy }, [copy]);
      }
    } catch (err) {
      port.postMessage({ error: err instanceof Error ? err.message : String(err) });
    }
  });
}

/** Registers `fee-stream-sw.js` (beside this page, subpath-safe) once and resolves true when ready to intercept. */
export async function ensureFeeStreamServiceWorker(): Promise<boolean> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return false;
  ensureMessageListener();
  if (!swReadyPromise) {
    swReadyPromise = (async () => {
      try {
        const reg = await navigator.serviceWorker.register(
          new URL('fee-stream-sw.js', document.baseURI).href,
        );
        await navigator.serviceWorker.ready;
        return Boolean(reg.active || navigator.serviceWorker.controller);
      } catch {
        return false;
      }
    })();
  }
  return swReadyPromise;
}

/**
 * Registers a `FeeStreamingSession` and returns its `/__fee_stream/<id>` URL
 * ready to pass directly to `<audio src=...>` or `<video src=...>`.
 */
export function registerFeeStreamSession(session: FeeStreamingSession): string {
  activeSessions.set(session.id, session);
  // Bound live sessions (each pins a CEK + range-block cache); evict
  // oldest — the currently-playing session is the most recent.
  const MAX_ACTIVE_SESSIONS = 8;
  while (activeSessions.size > MAX_ACTIVE_SESSIONS) {
    const oldest = activeSessions.keys().next().value;
    if (oldest === undefined) break;
    const evicted = activeSessions.get(oldest);
    activeSessions.delete(oldest);
    evicted?.close();
  }
  return `/__fee_stream/${encodeURIComponent(session.id)}`;
}

export function closeFeeStreamSession(streamUrl: string): void {
  const prefix = '/__fee_stream/';
  if (!streamUrl.startsWith(prefix)) return;
  const id = decodeURIComponent(streamUrl.slice(prefix.length));
  const session = activeSessions.get(id);
  if (session) {
    session.close();
    activeSessions.delete(id);
  }
}
