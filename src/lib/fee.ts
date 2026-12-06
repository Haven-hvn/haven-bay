/**
 * Filecoin Encryption Envelope (FEE, FRC-0120) scheme 2 helpers for The Haven Bay.
 *
 * Uses `filecoin-encryption-envelope` (COSE_Encrypt Tag 96 + chunked AES-256-GCM
 * STREAM alg -65793, A256KW recipient wrapping a fresh per-file CEK under the
 * VetKD KEK), matching `haven-cli` and `dsh-haven-aol` byte-for-byte.
 */

import * as fee from 'filecoin-encryption-envelope';

export const FEE_CHUNK_SIZE = fee.constants.DEFAULT_CHUNK_SIZE;

export async function deriveFeeKid(derivationInput: Uint8Array): Promise<Uint8Array> {
  const prefix = new TextEncoder().encode('haven-fee-kid:');
  const combined = new Uint8Array(prefix.length + derivationInput.length);
  combined.set(prefix, 0);
  combined.set(derivationInput, prefix.length);
  const digest = await crypto.subtle.digest('SHA-256', combined);
  return new Uint8Array(digest, 0, 16);
}

export function isFeeEnvelope(data: Uint8Array): boolean {
  if (data.length < 2) return false;
  return (data[0] === 0xd8 && data[1] === 0x60) || data[0] === 0xd0;
}

function streamFromBytes(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytes.length > 0) controller.enqueue(bytes);
      controller.close();
    },
  });
}

async function collectStream(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = stream.getReader();
  try {
    for (;;) {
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
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

export async function encryptFileFee(
  plaintext: Uint8Array,
  kek: Uint8Array,
  opts?: { kid?: Uint8Array; chunkSize?: number },
): Promise<Uint8Array> {
  if (kek.length !== fee.constants.KEY_SIZE) {
    throw new Error(`haven-bay: AES key must be ${fee.constants.KEY_SIZE} bytes, got ${kek.length}`);
  }
  const cek = crypto.getRandomValues(new Uint8Array(32));
  try {
    const recipient = opts?.kid !== undefined
      ? { alg: fee.constants.ALG_A256KW as -5, kek, kid: opts.kid }
      : { alg: fee.constants.ALG_A256KW as -5, kek };
    const encryptedStream = streamFromBytes(plaintext).pipeThrough(
      fee.encrypt({
        cek,
        contentLength: plaintext.length,
        ...(opts?.chunkSize !== undefined ? { chunkSize: opts.chunkSize } : {}),
        recipients: [recipient],
      }),
    );
    return await collectStream(encryptedStream);
  } finally {
    cek.fill(0);
  }
}

export async function decryptFileFee(
  sealed: Uint8Array,
  kek: Uint8Array,
  opts?: { kid?: Uint8Array },
): Promise<Uint8Array> {
  if (kek.length !== fee.constants.KEY_SIZE) {
    throw new Error(`haven-bay: AES key must be ${fee.constants.KEY_SIZE} bytes, got ${kek.length}`);
  }
  if (!isFeeEnvelope(sealed)) {
    throw new Error('haven-bay: payload is not a FEE (FRC-0120) COSE envelope');
  }
  const keys = opts?.kid !== undefined ? [{ kek, kid: opts.kid }, { kek }] : [{ kek }];
  const unwrapper = await fee.recipients.createA256KWUnwrapper(keys);
  const decryptedStream = streamFromBytes(sealed).pipeThrough(fee.decryptWith(unwrapper));
  return await collectStream(decryptedStream);
}

export async function decryptFileFeeRange(
  sealed: Uint8Array,
  kek: Uint8Array,
  start: number,
  end: number,
  opts?: { kid?: Uint8Array },
): Promise<Uint8Array> {
  if (kek.length !== fee.constants.KEY_SIZE) {
    throw new Error(`haven-bay: AES key must be ${fee.constants.KEY_SIZE} bytes, got ${kek.length}`);
  }
  if (!isFeeEnvelope(sealed)) {
    throw new Error('haven-bay: payload is not a FEE (FRC-0120) COSE envelope');
  }
  const keys = opts?.kid !== undefined ? [{ kek, kid: opts.kid }, { kek }] : [{ kek }];
  const unwrapper = await fee.recipients.createA256KWUnwrapper(keys);
  const result = await fee.decryptRangeWith(sealed, unwrapper, { offset: start, length: end - start });
  return await collectStream(result.stream);
}
