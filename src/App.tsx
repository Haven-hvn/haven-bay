import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  buildAndInspectDaos,
  CHAINS,
  decryptBytesAesGcm,
  loadBayConfig,
  saveBayConfig,
  scanArkivReleases,
  tryUnwrapIbeKey,
  unlockGateStandalone,
  vetKeyFromBase64,
  type BayConfig,
  type BayRelease,
  type DaoTrackerEntry,
  type Eip1193Provider,
  type ReleaseCategory,
} from './lib/protocol';
import {
  MAX_UPLOAD_BYTES,
  pinToFilecoinSynapse,
  publishToArkiv,
  sealUploadFile,
  type HavenUploadGroup,
  type SealedRelease,
} from './lib/uploader';
import { registerHavenOsBridge, type HavenOsBridgeClient } from './lib/osBridge';

type Tab = 'browse' | 'upload' | 'daos' | 'settings';

function fmtSize(bytes?: number): string {
  if (!bytes) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function shortAddr(addr: string): string {
  if (!addr || addr.length < 10) return addr || 'Anon';
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

function ShipLogo() {
  return (
    <svg width="46" height="46" viewBox="0 0 64 64" className="bay-logo" aria-hidden>
      <circle cx="32" cy="32" r="30" fill="#f3e9dc" stroke="#8b5a2b" strokeWidth="2" />
      <path d="M12 42 Q32 52 52 42 L47 50 Q32 56 17 50 Z" fill="#5c3a1e" />
      <rect x="30" y="13" width="3" height="29" fill="#5c3a1e" />
      <path d="M33 15 Q48 22 44 37 L33 35 Z" fill="#8b5a2b" />
      <path d="M29 18 Q18 24 21 36 L29 35 Z" fill="#a87644" />
      <text x="38" y="30" fontSize="9" fontWeight="bold" fill="#fff" textAnchor="middle">
        H
      </text>
    </svg>
  );
}

const BAY_UI_STORAGE_KEY = 'haven-bay:ui:v1';

interface BayUiState {
  tab: Tab;
  search: string;
  category: 'all' | ReleaseCategory;
  gatedOnly: boolean;
  visibleCount: number;
}

/** Resume the last Browse view (tab/search/filters) across reloads — the
 * desktop session restore remounts this app fresh. Validated defensively. */
function loadBayUiState(): Partial<BayUiState> {
  try {
    const raw = localStorage.getItem(BAY_UI_STORAGE_KEY);
    if (!raw) return {};
    const p = JSON.parse(raw) as Partial<BayUiState>;
    const out: Partial<BayUiState> = {};
    if (p.tab === 'browse' || p.tab === 'upload' || p.tab === 'daos' || p.tab === 'settings') out.tab = p.tab;
    if (typeof p.search === 'string') out.search = p.search.slice(0, 200);
    if (
      p.category === 'all' || p.category === 'audio' || p.category === 'video' ||
      p.category === 'game' || p.category === 'file' || p.category === 'other'
    ) {
      out.category = p.category;
    }
    if (typeof p.gatedOnly === 'boolean') out.gatedOnly = p.gatedOnly;
    if (typeof p.visibleCount === 'number' && Number.isFinite(p.visibleCount) && p.visibleCount >= 1 && p.visibleCount <= 100000) {
      out.visibleCount = Math.floor(p.visibleCount);
    }
    return out;
  } catch {
    return {};
  }
}

const BAY_UPLOAD_DRAFT_KEY = 'haven-bay:upload-draft:v1';

interface BayUploadDraft {
  grp: HavenUploadGroup;
  artist: string;
  album: string;
  description: string;
  tagsText: string;
  gated: boolean;
  chainId: number;
  tokenAddress: string;
  threshold: string;
}

/** Resume an interrupted share draft (the laborious text fields; the picked
 * file itself can't persist, and title is left to the filename prefill).
 * Cleared on successful publish. Validated defensively. */
function loadBayUploadDraft(): Partial<BayUploadDraft> {
  try {
    const raw = localStorage.getItem(BAY_UPLOAD_DRAFT_KEY);
    if (!raw) return {};
    const p = JSON.parse(raw) as Partial<BayUploadDraft>;
    const out: Partial<BayUploadDraft> = {};
    if (
      p.grp === 'haven.audio.full' || p.grp === 'haven.video.full' ||
      p.grp === 'haven.game.dance.pack' || p.grp === 'haven.file.full'
    ) {
      out.grp = p.grp;
    }
    for (const k of ['artist', 'album', 'description', 'tagsText', 'tokenAddress', 'threshold'] as const) {
      if (typeof p[k] === 'string') out[k] = (p[k] as string).slice(0, 500);
    }
    if (typeof p.gated === 'boolean') out.gated = p.gated;
    if (typeof p.chainId === 'number' && Number.isFinite(p.chainId) && p.chainId > 0) out.chainId = p.chainId;
    return out;
  } catch {
    return {};
  }
}

export function App() {
  const [config, setConfig] = useState<BayConfig>(() => loadBayConfig());
  const [persistedUi] = useState<Partial<BayUiState>>(() => loadBayUiState());
  const [tab, setTab] = useState<Tab>(persistedUi.tab ?? 'browse');
  const [search, setSearch] = useState(persistedUi.search ?? '');
  const [category, setCategory] = useState<'all' | ReleaseCategory>(persistedUi.category ?? 'all');
  const [gatedOnly, setGatedOnly] = useState(persistedUi.gatedOnly ?? false);
  // Rendered-row cap (the scan can return 500 releases); resets on filter
  // change. Persisted so a restored scroll position lands on real content.
  const ROW_PAGE = 250;
  const [visibleCount, setVisibleCount] = useState(persistedUi.visibleCount ?? ROW_PAGE);
  useEffect(() => {
    const write = () => {
      try {
        localStorage.setItem(BAY_UI_STORAGE_KEY, JSON.stringify({ tab, search, category, gatedOnly, visibleCount }));
      } catch {
        // ignore quota/unavailable storage
      }
    };
    const t = window.setTimeout(write, 300);
    window.addEventListener('pagehide', write);
    return () => {
      window.clearTimeout(t);
      window.removeEventListener('pagehide', write);
    };
  }, [tab, search, category, gatedOnly, visibleCount]);

  // Tab title follows the active tab (standalone tab-spotting).
  useEffect(() => {
    document.title =
      tab === 'upload'
        ? 'Share a File — Share Files'
        : tab === 'daos'
          ? 'Locked Folders — Share Files'
          : tab === 'settings'
            ? 'Settings — Share Files'
            : 'Share Files — send a file to the shared shelf';
  }, [tab]);
  // Reset the row cap on filter change — but not on mount, or the restored
  // cap (and the scroll position paired with it) would be wiped instantly.
  const firstFilterRunRef = useRef(true);
  useEffect(() => {
    if (firstFilterRunRef.current) {
      firstFilterRunRef.current = false;
      return;
    }
    setVisibleCount(ROW_PAGE);
  }, [search, category, gatedOnly]); // eslint-disable-line react-hooks/exhaustive-deps


  const [walletAddr, setWalletAddr] = useState<string | null>(null);
  const [osBridgeActive, setOsBridgeActive] = useState(false);
  const bridgeRef = useRef<HavenOsBridgeClient | null>(null);
  const providerRef = useRef<Eip1193Provider | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);

  // '/' jumps to the browse search box (unless already typing somewhere).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target;
      if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement || (t instanceof HTMLElement && t.isContentEditable)) return;
      if (tab !== 'browse') return;
      e.preventDefault();
      searchRef.current?.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [tab]);

  const [releases, setReleases] = useState<BayRelease[]>([]);
  const [daos, setDaos] = useState<DaoTrackerEntry[]>([]);
  // Starts true: the first scan is debounced 800ms, and an empty shelf
  // must not flash "share the first file" before it has even looked.
  const [scanning, setScanning] = useState(true);
  const [blockNumber, setBlockNumber] = useState<number | null>(null);
  const [scanError, setScanError] = useState<string | null>(null);
  const [keyring, setKeyring] = useState<Record<string, Uint8Array>>({});
  // Synchronous mirrors: state updates lag a render, so back-to-back unlocks
  // for the same gate would otherwise both prompt for a signature.
  const keyringRef = useRef<Record<string, Uint8Array>>({});
  const unlockInFlightRef = useRef<Map<string, Promise<Uint8Array | null>>>(new Map());
  // VetKeys per gate, kept alongside the derived key so Model-B files
  // (random per-file KEK IBE-wrapped at seal time) can be unwrapped
  // per download. The derived key is gate-scoped and cacheable; an
  // unwrapped per-file key is NOT — it must never enter keyringRef.
  const vetKeyByGateRef = useRef<Map<string, NonNullable<ReturnType<typeof vetKeyFromBase64>>>>(new Map());
  // Epoch of the cached derived key (and VetKey) per gate: a key unlocked
  // for one 30-day epoch cannot decrypt files sealed under another, so
  // epoch-mismatched requests must re-unlock instead of reusing it.
  const keyringEpochRef = useRef<Map<string, number>>(new Map());
  const [unlockingId, setUnlockingId] = useState<string | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  // Upload state (draft fields resume after reload; see loadBayUploadDraft)
  const [uploadDraft] = useState<Partial<BayUploadDraft>>(() => loadBayUploadDraft());
  const [file, setFile] = useState<File | null>(null);
  const [grp, setGrp] = useState<HavenUploadGroup>(uploadDraft.grp ?? 'haven.audio.full');
  const [title, setTitle] = useState('');
  const [artist, setArtist] = useState(uploadDraft.artist ?? '');
  const [album, setAlbum] = useState(uploadDraft.album ?? '');
  const [description, setDescription] = useState(uploadDraft.description ?? '');
  const [tagsText, setTagsText] = useState(uploadDraft.tagsText ?? 'haven, filecoin');
  const [gated, setGated] = useState(uploadDraft.gated ?? false);
  const [chainId, setChainId] = useState(uploadDraft.chainId ?? 8453);
  const [tokenAddress, setTokenAddress] = useState(uploadDraft.tokenAddress ?? '');
  const [threshold, setThreshold] = useState(uploadDraft.threshold ?? '1');
  useEffect(() => {
    const write = () => {
      try {
        localStorage.setItem(
          BAY_UPLOAD_DRAFT_KEY,
          JSON.stringify({ grp, artist, album, description, tagsText, gated, chainId, tokenAddress, threshold }),
        );
      } catch {
        // ignore quota/unavailable storage
      }
    };
    const t = window.setTimeout(write, 300);
    // Flush on pagehide: closing the tab inside the debounce window must
    // not lose the draft fields typed seconds ago.
    window.addEventListener('pagehide', write);
    return () => {
      window.clearTimeout(t);
      window.removeEventListener('pagehide', write);
    };
  }, [grp, artist, album, description, tagsText, gated, chainId, tokenAddress, threshold]);
  const [sealed, setSealed] = useState<SealedRelease | null>(null);
  const [cid, setCid] = useState('');
  const [busyStep, setBusyStep] = useState<string | null>(null);
  const [publishedKey, setPublishedKey] = useState<string | null>(null);
  const [dragOverFile, setDragOverFile] = useState(false);

  // One path for the file picker and drag-and-drop: pick, prefill the name,
  // and guess the kind — and invalidate any earlier seal, since a new file
  // can't reuse the old one's prepared upload.
  const pickFile = (f: File | null) => {
    setFile(f);
    if (f) {
      if (!title) setTitle(f.name.replace(/\.[^.]+$/, ''));
      if (f.type.startsWith('audio/')) setGrp('haven.audio.full');
      else if (f.type.startsWith('video/')) setGrp('haven.video.full');
      else if (f.name.endsWith('.zip') || f.name.endsWith('.sm') || f.name.endsWith('.ssc'))
        setGrp('haven.game.dance.pack');
      else setGrp('haven.file.full');
    }
    setSealed(null);
    setPublishedKey(null);
  };

  const plainErr = (err: unknown, fallback: string) => {
    const raw = err instanceof Error ? err.message : fallback;
    const lower = raw.toLowerCase();
    if (lower.includes('user rejected') || lower.includes('user denied') || lower.includes('rejected the request')) {
      return 'Cancelled — nothing was signed.';
    }
    if (lower.includes('insufficient funds')) return 'Not enough funds — add funds and try again.';
    const first = raw.split('\n').find((l) => l.trim().length > 0) ?? raw;
    return first.length > 120 ? `${first.slice(0, 120)}…` : first;
  };

  const notify = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast((c) => (c === msg ? null : c)), 3600);
  }, []);

  const updateConfig = useCallback((patch: Partial<BayConfig>) => {
    setConfig((prev) => {
      const next = { ...prev, ...patch };
      saveBayConfig(next);
      return next;
    });
  }, []);

  // Sequence guard: overlapping scans (mount + wallet change + desktop
  // refresh broadcast) must not let an older, slower scan overwrite a newer one.
  const refreshSeqRef = useRef(0);
  const refresh = useCallback(async () => {
    const seq = ++refreshSeqRef.current;
    setScanning(true);
    setScanError(null);
    try {
      const res = await scanArkivReleases(config);
      if (seq !== refreshSeqRef.current) return;
      setBlockNumber(res.blockNumber);
      if (res.error) setScanError(res.error);
      setReleases(res.releases);
      const inspected = await buildAndInspectDaos(res.releases, walletAddr);
      if (seq !== refreshSeqRef.current) return;
      setDaos(inspected);
    } catch {
      if (seq === refreshSeqRef.current) setScanError('scan failed');
    } finally {
      if (seq === refreshSeqRef.current) setScanning(false);
    }
  }, [config, walletAddr]);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  useEffect(() => {
    // Config changes on every Settings keystroke: debounce so typing a
    // shelf address coalesces into one scan instead of one per character.
    // (Manual refreshes and desktop entitiesChanged stay immediate.)
    const t = window.setTimeout(() => void refresh(), 800);
    return () => window.clearTimeout(t);
  }, [refresh]);

  // Reconnect recovery (standalone especially): rescan as soon as the
  // browser comes back online instead of waiting for a manual refresh.
  // Embedded, the desktop's own rescan also arrives via entitiesChanged.
  useEffect(() => {
    const onOnline = () => void refresh();
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [refresh]);

  // Per-tab scroll restoration: saves .bay-main scrollTop (debounced) and
  // restores it once per tab activation after the scan settles, so a reload
  // or session-restore remount returns to the same place in a long list.
  const mainRef = useRef<HTMLElement | null>(null);
  const scrollRestoredForRef = useRef<string | null>(null);
  useEffect(() => {
    const el = mainRef.current;
    if (!el) return;
    const key = `haven-bay:scroll:${tab}`;
    let t: number | undefined;
    const save = () => {
      try {
        sessionStorage.setItem(key, String(Math.round(el.scrollTop)));
      } catch {
        // ignore unavailable storage
      }
    };
    const onScroll = () => {
      window.clearTimeout(t);
      t = window.setTimeout(save, 200);
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('pagehide', save);
    return () => {
      el.removeEventListener('scroll', onScroll);
      window.removeEventListener('pagehide', save);
      window.clearTimeout(t);
      save();
    };
  }, [tab]);
  useEffect(() => {
    if (scanning || scrollRestoredForRef.current === tab) return;
    scrollRestoredForRef.current = tab;
    try {
      const saved = Number(sessionStorage.getItem(`haven-bay:scroll:${tab}`));
      const el = mainRef.current;
      if (el && Number.isFinite(saved) && saved > 0 && el.scrollTop === 0) {
        el.scrollTop = saved;
      }
    } catch {
      // ignore unavailable storage
    }
  }, [tab, scanning]);

  // Haven OS cross-site bridge (haven-os:v1)
  useEffect(() => {
    const bridge = registerHavenOsBridge({ appId: 'haven-bay' });
    if (!bridge) return;
    bridgeRef.current = bridge;

    void bridge.waitForWelcome(2000).then((w) => {
      if (!w) return;
      setOsBridgeActive(true);
      providerRef.current = bridge.provider as unknown as Eip1193Provider;
      if (w.config) {
        updateConfig({
          arkivPreset: w.config.arkivRpcUrl.includes('127.0.0.1')
            ? 'localhost'
            : w.config.arkivRpcUrl.includes('rabdi')
              ? 'rabdi'
              : 'custom',
          arkivRpcUrl: w.config.arkivRpcUrl,
          ipfsGateway: w.config.ipfsGateway,
          aolCanisterId: w.config.havenAolCanisterId,
          icpHost: w.config.icpHost,
        });
      }
      if (w.wallet?.address) {
        setWalletAddr(w.wallet.address.toLowerCase());
      }
    });

    const offAcc = bridge.onEvent('accountsChanged', (data) => {
      const accs = Array.isArray(data) ? (data as string[]) : [];
      setWalletAddr(accs[0] ? accs[0].toLowerCase() : null);
    });
    // The desktop broadcasts every shelf refresh (and every publish from
    // other apps): without this the browse list went stale until remount.
    const offEntities = bridge.onEvent('entitiesChanged', () => {
      void refreshRef.current();
    });
    return () => {
      offAcc();
      offEntities();
    };
  }, [updateConfig]);

  const connectWallet = async () => {
    try {
      if (bridgeRef.current?.connectedToHost) {
        const accs = (await bridgeRef.current.provider.request({ method: 'eth_requestAccounts' })) as string[];
        if (accs[0]) {
          providerRef.current = bridgeRef.current.provider as unknown as Eip1193Provider;
          setWalletAddr(accs[0].toLowerCase());
          notify(`Connected (${shortAddr(accs[0])}) — sharing with the desktop wallet.`);
        }
        return;
      }
      const eth = (window as unknown as { ethereum?: Eip1193Provider }).ethereum;
      if (!eth) throw new Error('No wallet found — install MetaMask or Rabby, or connect one on the desktop.');
      const accs = (await eth.request({ method: 'eth_requestAccounts' })) as string[];
      if (accs[0]) {
        providerRef.current = eth;
        setWalletAddr(accs[0].toLowerCase());
        notify(`Connected ${shortAddr(accs[0])}`);
      }
    } catch (err) {
      notify(plainErr(err, 'Wallet connection failed'));
    }
  };

  const unwrapForGate = (gateId: string, ibeCiphertext?: string): Uint8Array | null => {
    if (!ibeCiphertext) return null;
    const vetKey = vetKeyByGateRef.current.get(gateId);
    return vetKey ? tryUnwrapIbeKey(vetKey, ibeCiphertext) : null;
  };

  const unlockGate = async (gate: NonNullable<BayRelease['gate']>, epoch?: number, ibeCiphertext?: string): Promise<Uint8Array | null> => {
    const cached = keyringRef.current[gate.gateId];
    const cachedEpoch = keyringEpochRef.current.get(gate.gateId);
    if (cached && (epoch === undefined || cachedEpoch === epoch)) {
      return unwrapForGate(gate.gateId, ibeCiphertext) ?? cached;
    }
    const flightKey = `${gate.gateId}:${epoch ?? 'current'}`;
    const inFlight = unlockInFlightRef.current.get(flightKey);
    if (inFlight) {
      const derived = await inFlight;
      return (derived && unwrapForGate(gate.gateId, ibeCiphertext)) || derived;
    }
    const signingProvider = providerRef.current;
    const signingAddress = walletAddr;
    if (!signingAddress || !signingProvider) {
      notify('Connect your wallet first to unlock locked folders.');
      return null;
    }
    setUnlockingId(gate.gateId);
    const promise = (async (): Promise<Uint8Array | null> => {
    try {
      let rawKey: Uint8Array;
      if (bridgeRef.current?.connectedToHost) {
        const cached = await bridgeRef.current.getGateKey(gate.gateId, epoch);
        const resolved =
          cached ??
          (await bridgeRef.current.unlockGate({
            gateId: gate.gateId,
            chainId: gate.chainId,
            tokenAddress: gate.tokenAddress,
            threshold: gate.threshold,
            epoch,
          }));
        const vk = vetKeyFromBase64(resolved.vetKeyBase64);
        if (vk) vetKeyByGateRef.current.set(gate.gateId, vk);
        keyringEpochRef.current.set(gate.gateId, resolved.epoch);
        const bin = atob(resolved.rawKeyBase64);
        rawKey = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) rawKey[i] = bin.charCodeAt(i);
      } else {
        const res = await unlockGateStandalone({
          config,
          provider: signingProvider,
          address: signingAddress,
          chainId: gate.chainId,
          tokenAddress: gate.tokenAddress,
          threshold: gate.threshold,
          epoch,
        });
        rawKey = res.rawKey;
        vetKeyByGateRef.current.set(gate.gateId, res.vetKey);
        keyringEpochRef.current.set(gate.gateId, res.epoch);
      }
      keyringRef.current = { ...keyringRef.current, [gate.gateId]: rawKey };
      setKeyring((prev) => ({ ...prev, [gate.gateId]: rawKey }));
      notify('Unlocked! Locked files from that folder now open.');
      // Model-B files carry their own wrapped key: return the unwrapped
      // per-file key for this download only (derived key stays cached).
      return unwrapForGate(gate.gateId, ibeCiphertext) ?? rawKey;
    } catch (err) {
      notify(plainErr(err, 'Unlock failed'));
      return null;
    } finally {
      unlockInFlightRef.current.delete(flightKey);
      setUnlockingId((cur) => (cur === gate.gateId ? null : cur));
    }
    })();
    unlockInFlightRef.current.set(flightKey, promise);
    return promise;
  };

  const handleDownload = async (r: BayRelease) => {
    if (!r.downloadUrl) {
      notify('This file has no stored copy attached yet.');
      return;
    }
    setDownloadingId(r.entityKey);
    try {
      let key: Uint8Array | null = null;
      if (r.encrypted && r.gate) {
        key = await unlockGate(r.gate, r.epoch, r.ibeCiphertext);
        if (!key) return;
      }
      const cacheKey = r.cid
        ? r.encrypted
          ? `piece:${r.cid}`
          : `fcid:${r.cid}`
        : `url:${r.downloadUrl}`;

      let rawBytes: Uint8Array | null = null;
      if (bridgeRef.current?.connectedToHost) {
        try {
          const hit = await bridgeRef.current.mediaCacheGet(cacheKey);
          if (hit?.bytes) {
            rawBytes = new Uint8Array(hit.bytes);
            notify(`Loaded ${r.title} from this device's saved files…`);
          }
        } catch {
          // Fall back to network fetch
        }
      }

      if (!rawBytes) {
        notify(`Fetching ${r.title}…`);
        const transferId = `hb-dl-${r.cid || r.entityKey}`;
        const fromSource = r.encrypted ? 'Shared shelf (locked file)' : 'Shared shelf';
        bridgeRef.current?.reportTransfer({
          id: transferId,
          direction: 'download',
          label: r.title,
          from: fromSource,
          to: 'Your device',
          loaded: 0,
          ...(r.sizeBytes ? { total: r.sizeBytes } : {}),
          status: 'active',
        });
        try {
          const resp = await fetch(r.downloadUrl);
          if (!resp.ok) throw new Error(`Gateway returned HTTP ${resp.status}`);
          const headerTotal = Number(resp.headers.get('content-length') || 0);
          const total = headerTotal > 0 ? headerTotal : r.sizeBytes || undefined;

          if (resp.body && bridgeRef.current?.connectedToHost) {
            const reader = resp.body.getReader();
            const chunks: Uint8Array[] = [];
            let loaded = 0;
            let lastEmit = 0;
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value) {
                chunks.push(value);
                loaded += value.byteLength;
                const now = Date.now();
                if (now - lastEmit >= 100) {
                  lastEmit = now;
                  bridgeRef.current.reportTransfer({
                    id: transferId,
                    direction: 'download',
                    label: r.title,
                    from: fromSource,
                    to: 'Your device',
                    loaded,
                    ...(total ? { total } : {}),
                    status: 'active',
                  });
                }
              }
            }
            rawBytes = new Uint8Array(loaded);
            let offset = 0;
            for (const chunk of chunks) {
              rawBytes.set(chunk, offset);
              offset += chunk.byteLength;
            }
          } else {
            rawBytes = new Uint8Array(await resp.arrayBuffer());
          }

          bridgeRef.current?.reportTransfer({
            id: transferId,
            direction: 'download',
            label: r.title,
            from: fromSource,
            to: 'Your device',
            loaded: rawBytes.byteLength,
            total: rawBytes.byteLength,
            status: 'done',
          });
        } catch (err) {
          bridgeRef.current?.reportTransfer({
            id: transferId,
            direction: 'download',
            label: r.title,
            status: 'error',
            detail: plainErr(err, 'Download failed'),
          });
          throw err;
        }
        if (bridgeRef.current?.connectedToHost) {
          const cacheBuf = new ArrayBuffer(rawBytes.byteLength);
          new Uint8Array(cacheBuf).set(rawBytes);
          void bridgeRef.current
            .mediaCachePut({
              key: cacheKey,
              bytes: cacheBuf,
              mimeType: r.mimeType || 'application/octet-stream',
              encrypted: Boolean(r.encrypted),
            })
            .catch(() => undefined);
        }
      }

      let bytes: Uint8Array = rawBytes;
      if (r.encrypted && key) {
        bytes = await decryptBytesAesGcm(bytes, key);
      }
      const buf = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(buf).set(bytes);
      const blob = new Blob([buf], { type: r.mimeType || 'application/octet-stream' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = r.title.replace(/[^\w.-]+/g, '_');
      // Some browsers ignore clicks on detached anchors; attach for the
      // click and remove right after (URL revoked 10s later below).
      document.body.appendChild(a);
      a.click();
      a.remove();
      // Release the blob URL once the download has had time to start;
      // revoking immediately can cancel it in some browsers.
      const objectUrl = a.href;
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
      notify(`Saved ${r.title} to your device${r.encrypted ? ' (unlocked as it downloaded)' : ''}.`);
    } catch (err) {
      notify(plainErr(err, 'Download failed'));
    } finally {
      setDownloadingId(null);
    }
  };

  // Snapshot of every input that changes the sealed output. If any of them
  // change after sealing, the stored file ID no longer matches the sealed
  // bytes — publishing would pair new metadata with old ciphertext.
  const sealInputKey = JSON.stringify([
    file?.name ?? null,
    file?.size ?? null,
    grp,
    title,
    artist,
    album,
    description,
    tagsText,
    gated,
    chainId,
    tokenAddress,
    threshold,
  ]);
  const [sealedInputKey, setSealedInputKey] = useState<string | null>(null);
  useEffect(() => {
    if (sealed && sealedInputKey !== null && sealedInputKey !== sealInputKey) {
      setSealed(null);
      setCid('');
      setPublishedKey(null);
    }
  }, [sealInputKey, sealed, sealedInputKey]);

  const handleSeal = async () => {
    if (!file) return;
    setBusyStep('Step 1: Preparing your file…');
    try {
      const s = await sealUploadFile(
        {
          file,
          grp,
          title: title || file.name,
          artist,
          album,
          description,
          tags: tagsText.split(',').map((t) => t.trim()).filter(Boolean),
          gated,
          chainId,
          tokenAddress,
          threshold,
        },
        walletAddr,
        config,
      );
      setSealed(s);
      setSealedInputKey(sealInputKey);
      setCid('');
      setPublishedKey(null);
      notify(`Prepared ${file.name} (${s.ciphertextBytes.byteLength.toLocaleString()} bytes).`);
    } catch (err) {
      notify(plainErr(err, 'Preparing the file failed'));
    } finally {
      setBusyStep(null);
    }
  };

  const handlePinSynapse = async () => {
    if (!sealed) return;
    if (!walletAddr || !providerRef.current) {
      notify('Connect your wallet first to store the file online.');
      return;
    }
    setBusyStep('Step 2: Storing your file online…');
    const transferId = `hb-ul-${Date.now().toString(36)}`;
    const uploadLabel = title || file?.name || 'Shared file';
    bridgeRef.current?.reportTransfer({
      id: transferId,
      direction: 'upload',
      label: uploadLabel,
      from: 'Share Files',
      to: 'The shared shelf',
      loaded: 0,
      total: sealed.ciphertextBytes.byteLength,
      status: 'active',
      detail: `Uploading ${fmtSize(sealed.ciphertextBytes.byteLength)}…`,
    });
    try {
      const res = await pinToFilecoinSynapse({
        provider: providerRef.current,
        address: walletAddr,
        bytes: sealed.ciphertextBytes,
        onProgress: (loaded, total) => {
          bridgeRef.current?.reportTransfer({
            id: transferId,
            direction: 'upload',
            label: uploadLabel,
            from: 'Share Files',
            to: 'The shared shelf',
            loaded,
            total,
            status: 'active',
          });
        },
        onStatus: (m) => {
          setBusyStep(m);
          bridgeRef.current?.reportTransfer({
            id: transferId,
            direction: 'upload',
            label: uploadLabel,
            from: 'Share Files',
            to: 'The shared shelf',
            status: 'active',
            detail: m,
          });
        },
      });
      setCid(res.pieceCid);
      bridgeRef.current?.reportTransfer({
        id: transferId,
        direction: 'upload',
        label: uploadLabel,
        from: 'Share Files',
        to: 'The shared shelf',
        loaded: sealed.ciphertextBytes.byteLength,
        total: sealed.ciphertextBytes.byteLength,
        status: 'done',
      });
      if (bridgeRef.current?.connectedToHost && sealed.ciphertextBytes.byteLength > 0) {
        const cacheBuf = new ArrayBuffer(sealed.ciphertextBytes.byteLength);
        new Uint8Array(cacheBuf).set(sealed.ciphertextBytes);
        void bridgeRef.current
          .mediaCachePut({
            key: `piece:${res.pieceCid}`,
            bytes: cacheBuf,
            mimeType: file?.type || 'application/octet-stream',
            encrypted: gated,
          })
          .catch(() => undefined);
      }
      notify(`Stored online ✓ File ID ${res.pieceCid.slice(0, 16)}…`);
    } catch (err) {
      bridgeRef.current?.reportTransfer({
        id: transferId,
        direction: 'upload',
        label: uploadLabel,
        status: 'error',
        detail: plainErr(err, 'Storing online failed'),
      });
      notify(plainErr(err, 'Storing online failed'));
    } finally {
      setBusyStep(null);
    }
  };

  const handlePublishArkiv = async () => {
    if (!sealed || !cid.trim() || publishedKey) return;
    if (!walletAddr || !providerRef.current) {
      notify('Connect your wallet first to list the file on the shelf.');
      return;
    }
    setBusyStep('Step 3: Listing it on the shared shelf…');
    try {
      const res = await publishToArkiv({
        provider: providerRef.current,
        address: walletAddr,
        config,
        sealed,
        cid: cid.trim(),
        onStatus: (m) => setBusyStep(m),
      });
      setPublishedKey(res.entityKey);
      try {
        localStorage.removeItem(BAY_UPLOAD_DRAFT_KEY);
      } catch {
        // ignore unavailable storage
      }
      notify(`It's on the shared shelf ✓`);
      await refresh();
    } catch (err) {
      notify(plainErr(err, 'Listing on the shelf failed'));
    } finally {
      setBusyStep(null);
    }
  };

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return releases.filter((r) => {
      if (category !== 'all' && r.category !== category) return false;
      if (gatedOnly && !r.gate) return false;
      if (!q) return true;
      return (
        r.title.toLowerCase().includes(q) ||
        r.grp.toLowerCase().includes(q) ||
        r.uploader.toLowerCase().includes(q) ||
        (r.cid && r.cid.toLowerCase().includes(q)) ||
        r.tags.some((t) => t.toLowerCase().includes(q))
      );
    });
  }, [category, gatedOnly, releases, search]);

  const visibleRows = filtered.slice(0, visibleCount);

  // A locked file sealed without a valid token/threshold would be
  // encrypted under a key nobody can ever recover — block it up front.
  const gatedThreshold = threshold.trim() || '1';
  const gatedInvalid =
    gated &&
    (!/^0x[0-9a-fA-F]{40}$/.test(tokenAddress.trim()) ||
      !/^\d+$/.test(gatedThreshold) ||
      BigInt(gatedThreshold) <= 0n);
  const fileTooLarge = Boolean(file && file.size > MAX_UPLOAD_BYTES);

  return (
    <div className="bay-app">
      <header className="bay-header">
        <div className="bay-brand" role="button" tabIndex={0} aria-label="Share Files — browse files" onClick={() => setTab('browse')} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setTab('browse'); } }}>
          <ShipLogo />
          <div>
            <h1>Share Files</h1>
            <div className="bay-tagline">Open to everyone, or locked for token holders</div>
          </div>
        </div>

        <nav className="bay-nav">
          <button className={tab === 'browse' ? 'active' : ''} aria-pressed={tab === 'browse'} onClick={() => setTab('browse')}>
            Browse Files ({releases.length})
          </button>
          <button className={tab === 'upload' ? 'active' : ''} aria-pressed={tab === 'upload'} onClick={() => setTab('upload')}>
            ▲ Share a File
          </button>
          <button className={tab === 'daos' ? 'active' : ''} aria-pressed={tab === 'daos'} onClick={() => setTab('daos')}>
            Locked Folders ({daos.length})
          </button>
          <button className={tab === 'settings' ? 'active' : ''} aria-pressed={tab === 'settings'} onClick={() => setTab('settings')}>
            Settings
          </button>
        </nav>

        <div className="bay-status">
          {osBridgeActive ? <span className="bay-pill ok" title="Connected to the desktop — unlocks are shared">● DESKTOP ✓</span> : <a className="bay-pill" href="https://web3-desktop.pinme.dev/?app=haven-bay" target="_blank" rel="noopener noreferrer" title="You're viewing this app on its own. Open it inside Desktop 98 and your wallet and unlocks are shared with the other apps.">○ desktop link off ↗</a>}
          <span className="bay-pill" title={config.arkivRpcUrl}>
            {config.arkivPreset.toUpperCase()}
            {blockNumber ? ` #${blockNumber}` : ''}
          </span>
          <button className="bay-btn" onClick={() => void connectWallet()}>
            {walletAddr ? shortAddr(walletAddr) : 'Connect Wallet'}
          </button>
        </div>
      </header>

      <main className="bay-main" ref={mainRef}>
        {tab === 'browse' && (
          <>
            <div className="bay-searchbar">
              <input
                type="search"
                ref={searchRef}
                className="bay-search-input"
                placeholder="Search titles, people, or tokens…  ( / )"
                aria-label="Search shared files"
                aria-keyshortcuts="/"
                enterKeyHint="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              <button className="bay-btn" disabled={scanning} onClick={() => void refresh()}>
                {scanning ? 'Looking…' : '↻ Look again'}
              </button>
              <button className="bay-btn bay-btn-primary" onClick={() => setTab('upload')}>
                ▲ Share a file
              </button>
            </div>

            <div className="bay-filters">
              {(['all', 'audio', 'video', 'game', 'file'] as const).map((c) => (
                <label key={c} className="bay-check">
                  <input type="radio" name="cat" checked={category === c} onChange={() => setCategory(c)} />
                  {c === 'all' ? 'All' : c === 'game' ? 'Dance packs' : c.charAt(0).toUpperCase() + c.slice(1)}
                </label>
              ))}
              <label className="bay-check" style={{ marginLeft: 12 }}>
                <input type="checkbox" checked={gatedOnly} onChange={(e) => setGatedOnly(e.target.checked)} />
                Locked folders only
              </label>
            </div>

            {scanError && <div className="bay-alert" role="alert">Couldn&apos;t reach the file shelf — try Look again.</div>}

            <table className="bay-table">
              <thead>
                <tr>
                  <th style={{ width: 92 }}>Type</th>
                  <th>Name</th>
                  <th style={{ width: 78 }}>Size</th>
                  <th style={{ width: 130 }}>Access</th>
                  <th style={{ width: 112 }}>Shared by</th>
                  <th style={{ width: 138 }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {filtered.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="bay-empty">
                      {scanning ? (
                        'Looking for shared files…'
                      ) : (
                        <>
                          Nothing matches here yet.{' '}
                          <button className="bay-btn bay-btn-xs bay-btn-primary" onClick={() => setTab('upload')}>
                            ▲ Share the first file
                          </button>
                        </>
                      )}
                    </td>
                  </tr>
                ) : (
                  <>
                  {visibleRows.map((r) => {
                    const unlocked = r.gate ? Boolean(keyring[r.gate.gateId]) : true;
                    return (
                      <tr key={r.entityKey}>
                        <td className="bay-cat">
                          <strong>
                            {r.category === 'audio'
                              ? 'Song'
                              : r.category === 'video'
                                ? 'Video'
                                : r.category === 'game'
                                  ? 'Dance pack'
                                  : r.category === 'file'
                                    ? 'File'
                                    : 'Other'}
                          </strong>
                        </td>
                        <td>
                          <div className="bay-title-row">
                            <span className="bay-title">{r.title}</span>
                            {r.attested && (
                              <span className="bay-skull" title="Shared by someone checked as a member of this folder">
                                ✓ Member
                              </span>
                            )}
                          </div>
                          <div className="bay-meta">
                            <span className="bay-mono">
                              ID …{r.cid ? r.cid.slice(-8) : r.entityKey.slice(-8)}
                            </span>
                            {r.description && <span> · {r.description.slice(0, 72)}</span>}
                          </div>
                        </td>
                        <td className="bay-num">{fmtSize(r.sizeBytes)}</td>
                        <td>
                          {!r.gate ? (
                            <span className="bay-tag pub">🌐 Open</span>
                          ) : unlocked ? (
                            <span className="bay-tag ok">🔓 Unlocked</span>
                          ) : (
                            <button
                              className="bay-btn bay-btn-xs"
                              disabled={unlockingId === r.gate?.gateId}
                              onClick={() => r.gate && void unlockGate(r.gate, r.epoch)}
                            >
                              {unlockingId === r.gate?.gateId ? 'Unlocking…' : '🔓 Unlock once'}
                            </button>
                          )}
                        </td>
                        <td className="bay-mono">{shortAddr(r.uploader)}</td>
                        <td className="bay-actions">
                          <button className="bay-btn bay-btn-xs" disabled={downloadingId === r.entityKey} onClick={() => void handleDownload(r)}>
                            ⬇ {downloadingId === r.entityKey ? 'Getting…' : r.encrypted ? 'Get & unlock' : 'Get'}
                          </button>
                          <button
                            className="bay-btn bay-btn-xs"
                            onClick={async () => {
                              const uri = `haven://${r.cid || r.entityKey}`;
                              let copied = false;
                              try {
                                await navigator.clipboard.writeText(uri);
                                copied = true;
                              } catch {
                                // Non-secure origins have no async Clipboard
                                // API — fall back to a temporary textarea.
                                try {
                                  const ta = document.createElement('textarea');
                                  ta.value = uri;
                                  ta.style.position = 'fixed';
                                  ta.style.opacity = '0';
                                  document.body.appendChild(ta);
                                  ta.select();
                                  copied = document.execCommand('copy');
                                  document.body.removeChild(ta);
                                } catch {
                                  copied = false;
                                }
                              }
                              notify(copied ? 'Link copied.' : `Copy failed — the link is ${uri}`);
                            }}
                          >
                            🧲 Copy link
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                  {filtered.length > visibleRows.length && (
                    <tr>
                      <td colSpan={6} className="bay-empty">
                        Showing {visibleRows.length} of {filtered.length} files.{' '}
                        <button className="bay-btn bay-btn-xs" onClick={() => setVisibleCount((c) => c + ROW_PAGE)}>
                          Show {Math.min(ROW_PAGE, filtered.length - visibleRows.length)} more
                        </button>
                      </td>
                    </tr>
                  )}
                  </>
                )}
              </tbody>
            </table>
          </>
        )}

        {tab === 'upload' && (
          <div
            className="bay-panel"
            onPaste={(e) => {
              // Paste-to-attach (screenshots land on the clipboard as files);
              // text pastes into the name/tag fields still win when present.
              const f = e.clipboardData.files?.[0];
              if (!f) return;
              const target = e.target as HTMLElement;
              const typingText =
                target instanceof HTMLTextAreaElement ||
                target.isContentEditable ||
                (target instanceof HTMLInputElement && target.type === 'text');
              if (typingText && e.clipboardData.getData('text/plain')) return;
              e.preventDefault();
              pickFile(f);
            }}
          >
            <h2>Share a file — in three steps</h2>
            <p className="bay-sub">
              <strong>1.</strong> Pick a file and name it. <strong>2.</strong> Choose who can open it.
              {' '}<strong>3.</strong> We store it online and list it on the shared shelf — songs and videos
              appear in <strong>Music &amp; Video</strong>, dance packs in the <strong>Dance Game</strong>,
              other files in <strong>My Files</strong>.
            </p>

            <div className="bay-form">
              <label htmlFor="bay-grp">What kind of file is it?</label>
              <select
                id="bay-grp"
                value={grp}
                onChange={(e) => setGrp(e.target.value as HavenUploadGroup)}
              >
                <option value="haven.audio.full">Song → Music &amp; Video</option>
                <option value="haven.video.full">Video → Music &amp; Video</option>
                <option value="haven.game.dance.pack">Dance pack → Dance Game</option>
                <option value="haven.file.full">Other file → My Files</option>
              </select>

              <label htmlFor="bay-file">Choose the file</label>
              <div
                className={`bay-dropzone${dragOverFile ? ' dragging' : ''}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOverFile(true);
                }}
                onDragLeave={() => setDragOverFile(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragOverFile(false);
                  pickFile(e.dataTransfer.files?.[0] ?? null);
                }}
              >
                <span className="bay-dropzone-hint">
                  📤 Drag or paste a file here, or choose one below
                  {file ? ` — ${file.name} (${fmtSize(file.size)})` : ''}
                </span>
                <input
                  id="bay-file"
                  type="file"
                  onChange={(e) => pickFile(e.target.files?.[0] ?? null)}
                />
              </div>

              <label htmlFor="bay-title">Name it</label>
              <input id="bay-title" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Give it a clear name" />

              <label htmlFor="bay-artist">Your name or handle</label>
              <input id="bay-artist" value={artist} onChange={(e) => setArtist(e.target.value)} placeholder="Creator handle or 0x…" />

              <label htmlFor="bay-album">Series or folder (optional)</label>
              <input id="bay-album" value={album} onChange={(e) => setAlbum(e.target.value)} placeholder="e.g. Friday Mixes" />

              <label htmlFor="bay-tags">Tags</label>
              <input id="bay-tags" value={tagsText} onChange={(e) => setTagsText(e.target.value)} />

              <label htmlFor="bay-desc">Description (optional)</label>
              <textarea id="bay-desc" rows={2} value={description} onChange={(e) => setDescription(e.target.value)} />

              <label>Who can open it?</label>
              <label className="bay-check">
                <input type="checkbox" checked={gated} onChange={(e) => setGated(e.target.checked)} />
                Only people with a token — lock this file (pick the token below)
              </label>

              {gated && (
                <>
                  <label htmlFor="bay-chain">Token's network</label>
                  <select id="bay-chain" value={chainId} onChange={(e) => setChainId(Number(e.target.value))}>
                    {Object.values(CHAINS).map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>

                  <label htmlFor="bay-token">Token address</label>
                  <input
                    id="bay-token"
                    className="bay-mono"
                    value={tokenAddress}
                    onChange={(e) => setTokenAddress(e.target.value)}
                    placeholder="Paste the token address (0x…)"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                  />

                  <label htmlFor="bay-threshold">How many must they hold?</label>
                  <input id="bay-threshold" className="bay-mono" inputMode="numeric" value={threshold} onChange={(e) => setThreshold(e.target.value)} />
                  {gatedInvalid && (
                    <p className="bay-alert" role="alert">
                      For a locked file, paste the token address (0x…) and a whole-number amount above zero — otherwise nobody could ever open it.
                    </p>
                  )}
                </>
              )}
            </div>

            {fileTooLarge && (
              <p className="bay-alert" role="alert">
                That file is over the 256 MB sharing limit — pick a smaller file.
              </p>
            )}
            <div className="bay-step-row">
              <button className="bay-btn bay-btn-primary" disabled={!file || Boolean(busyStep) || gatedInvalid || fileTooLarge} onClick={() => void handleSeal()}>
                1. {gated ? 'Lock & prepare' : 'Prepare file'}
              </button>
              <button className="bay-btn" disabled={!sealed || Boolean(busyStep) || Boolean(publishedKey)} onClick={() => void handlePinSynapse()}>
                2. Store online
              </button>
              <button
                className="bay-btn bay-btn-primary"
                disabled={!sealed || !cid.trim() || Boolean(busyStep) || Boolean(publishedKey)}
                onClick={() => void handlePublishArkiv()}
              >
                {publishedKey ? '✓ Listed' : '3. List it on the shelf'}
              </button>
            </div>

            {sealed && (
              <div className="bay-form" style={{ marginTop: 10 }}>
                <label htmlFor="bay-cid">Stored file ID</label>
                <input
                  id="bay-cid"
                  className="bay-mono"
                  value={cid}
                  onChange={(e) => setCid(e.target.value)}
                  placeholder="Filled in by step 2 — or paste an existing file ID"
                />
              </div>
            )}

            {busyStep && <div className="bay-alert info" role="status">{busyStep}</div>}
            {publishedKey && (
              <div className="bay-alert ok" role="status">
                ✓ It&apos;s on the shared shelf! It should now show up in this desktop&apos;s apps.{' '}
                <button
                  type="button"
                  className="bay-btn bay-btn-xs bay-btn-primary"
                  onClick={() => {
                    // Embedded: ask the desktop to open My Files beside this
                    // window. Standalone: open Desktop 98 there instead of
                    // leaving the user to hunt for the new shelf entry.
                    if (osBridgeActive && window.parent !== window && document.referrer) {
                      window.parent.postMessage(
                        { type: 'HAVEN_OS_OPEN_APP', appId: 'explorer' },
                        new URL(document.referrer).origin,
                      );
                    } else {
                      window.open('https://web3-desktop.pinme.dev/?app=explorer', '_blank', 'noopener,noreferrer');
                    }
                  }}
                >
                  See it in My Files →
                </button>
              </div>
            )}

            {sealed && (
              <details>
                <summary style={{ cursor: 'pointer', fontSize: 12 }}>What&apos;s inside (technical details)</summary>
                <pre className="bay-pre">{JSON.stringify(sealed.envelopePreview, null, 2)}</pre>
              </details>
            )}
          </div>
        )}

        {tab === 'daos' && (
          <div className="bay-panel">
            <h2>Locked folders ({daos.length})</h2>
            <table className="bay-table">
              <thead>
                <tr>
                  <th>Folder</th>
                  <th>Token</th>
                  <th>Files</th>
                  <th>You</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {daos.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="bay-empty">
                      No locked folders found yet — they appear as people share locked files.{" "}
                      <button type="button" className="bay-btn bay-btn-xs" onClick={() => void refresh()}>
                        🔄 Look again
                      </button>
                    </td>
                  </tr>
                ) : (
                  daos.map((d) => (
                    <tr key={d.gateId}>
                      <td>
                        <strong>{d.name}</strong> ({d.symbol})
                      </td>
                      <td className="bay-mono">
                        {d.chain}:{d.tokenAddress}
                      </td>
                      <td className="bay-num">{d.itemCount}</td>
                      <td>
                        {keyring[d.gateId] ? (
                          <span className="bay-tag ok">🔓 Unlocked</span>
                        ) : d.standing === 'member' ? (
                          <span className="bay-tag ok">✓ Member ({d.balanceFormatted})</span>
                        ) : (
                          <span className="bay-tag">Locked</span>
                        )}
                      </td>
                      <td>
                        <button
                          className="bay-btn bay-btn-xs"
                          disabled={unlockingId === d.gateId || Boolean(keyring[d.gateId])}
                          title={keyring[d.gateId] ? 'This folder is unlocked on this device' : 'One wallet signature unlocks this folder everywhere'}
                          onClick={() =>
                            void unlockGate({
                              gateId: d.gateId,
                              chain: d.chain,
                              chainId: d.chainId,
                              tokenAddress: d.tokenAddress,
                              threshold: d.threshold,
                            })
                          }
                        >
                          {unlockingId === d.gateId ? 'Unlocking…' : keyring[d.gateId] ? '🔓 Unlocked' : '🔓 Unlock once'}
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}

        {tab === 'settings' && (
          <div className="bay-panel">
            <h2>Settings (advanced)</h2>
            <div className="bay-form">
              <label htmlFor="bay-preset">File shelf</label>
              <select
                id="bay-preset"
                value={config.arkivPreset}
                onChange={(e) => {
                  const p = e.target.value as BayConfig['arkivPreset'];
                  updateConfig({
                    arkivPreset: p,
                    arkivRpcUrl:
                      p === 'rabdi'
                        ? 'https://rpc.rabdi.db-chain.testnet.arkiv.network'
                        : p === 'localhost'
                          ? 'http://127.0.0.1:8545'
                          : config.arkivRpcUrl,
                  });
                }}
              >
                <option value="rabdi">Rabdi shelf (default)</option>
                <option value="localhost">This computer</option>
                <option value="custom">Custom address</option>
              </select>

              <label htmlFor="bay-rpc">File shelf address</label>
              <input
                id="bay-rpc"
                className="bay-mono"
                value={config.arkivRpcUrl}
                onChange={(e) => updateConfig({ arkivPreset: 'custom', arkivRpcUrl: e.target.value })}
              />

              <label htmlFor="bay-gateway">File server gateway</label>
              <input
                id="bay-gateway"
                className="bay-mono"
                value={config.ipfsGateway}
                onChange={(e) => updateConfig({ ipfsGateway: e.target.value })}
              />

              <label htmlFor="bay-canister">Unlock helper address</label>
              <input
                id="bay-canister"
                className="bay-mono"
                value={config.aolCanisterId}
                onChange={(e) => updateConfig({ aolCanisterId: e.target.value })}
              />
            </div>
            <div className="bay-step-row">
              <button
                className="bay-btn bay-btn-primary"
                onClick={() => {
                  notify('Settings saved — looking for shared files again.');
                  void refresh();
                }}
              >
                Save &amp; look again
              </button>
            </div>
          </div>
        )}
      </main>

      {toast && <div className="bay-toast" role="status">{toast}</div>}
    </div>
  );
}

export default App;
