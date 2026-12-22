import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import {
  TTSEngine,
  deleteModelFromStorage,
  normalizeVoiceId,
  DEFAULT_VOICE_ID,
  PIPER_VOICES,
  type ModelStatus,
  type ProgressEvent as TtsProgressEvent,
  type TTSBackendMode,
} from './tts';
import { WebAudioPlayer, type PlayHandle } from './player';
import { watchInstallState, type InstallState } from './install';
import {
  exportDocumentAudio,
  type ExportProgress,
} from './export';
import { downloadBlob } from './audio';
import { QRCodeSVG } from 'qrcode.react';
import {
  createJob as createTtsJob,
  cancelJob as cancelTtsJob,
  pauseJob as pauseTtsJob,
  resumeJob as resumeTtsJob,
  deleteJob as deleteTtsJob,
  downloadJob as downloadTtsJob,
  streamJobLive,
  listJobs,
  subscribe as subscribeJobs,
  resumeAll as resumeAllJobs,
  totalStoredBytes,
  clearTerminalJobs,
  type JobRecord,
  type JobEngine,
} from './jobs';
import {
  getAllDocuments,
  putDocument,
  updateProgress as updateLibraryProgress,
  deleteDocument as deleteLibraryDocument,
  syncLibraryFromServer,
  pushDocumentToServer,
  pushProgressToServer,
  deleteDocumentFromServer,
} from './library';
import { apiUrl, isJsonResponse } from './api';
import {
  getSummary,
  putSummary,
  deleteSummary,
} from './summaries';
import { extractiveSummarize, pickTopN } from './summarize';

/* ------------------------------------------------------------------ */
/* Types & constants                                                   */
/* ------------------------------------------------------------------ */
type ViewName = 'dashboard' | 'library' | 'reader' | 'settings';

interface Document {
  id: string;
  name: string;
  textChunks: string[];
  thumbnail: string;
  lastReadIndex: number;
  totalSentences: number;
  addedAt: number;
}

interface VoiceOption {
  id: string;
  name: string;
  description: string;
  tier?: 'Premium';
}

interface Settings {
  voice: string;
  speed: number;
  highlightColor: string;
  autoScroll: boolean;
  preferredFormat: 'wav' | 'mp3';
  ttsBackend: TTSBackendMode;
  exportEngine: JobEngine;
}

const VOICES: VoiceOption[] = PIPER_VOICES.map((v) => ({
  id: v.id,
  name: v.name,
  description: v.description,
  tier: v.tier,
}));

const HIGHLIGHT_SWATCHES = [
  { value: 'rgba(248,160,16,0.28)',  label: 'Amber' },
  { value: 'rgba(0,91,196,0.18)',    label: 'Blue'  },
  { value: 'rgba(118,179,90,0.22)',  label: 'Sage'  },
  { value: 'rgba(218,135,199,0.22)', label: 'Rose'  },
  { value: 'rgba(176,177,188,0.30)', label: 'Stone' },
];

const DEFAULT_SETTINGS: Settings = {
  voice: DEFAULT_VOICE_ID,
  speed: 1,
  highlightColor: 'rgba(248,160,16,0.28)',
  autoScroll: true,
  preferredFormat: 'mp3',
  ttsBackend: 'auto',
  exportEngine: 'kokoro',
};

const NAV_ITEMS: Array<{ id: ViewName; label: string; icon: string }> = [
  { id: 'dashboard', label: 'Dashboard', icon: 'dashboard' },
  { id: 'library',   label: 'Library',   icon: 'library_books' },
  { id: 'reader',    label: 'Reader',    icon: 'menu_book' },
  { id: 'settings',  label: 'Settings',  icon: 'settings' },
];

const SPEED_PRESETS = [1, 1.25, 1.5, 2];

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */
const generateThumbnail = async (pdf: any): Promise<string> => {
  let canvas: HTMLCanvasElement | null = null;
  let page: any = null;
  try {
    page = await pdf.getPage(1);
    // Keep this low — a full-quality thumbnail on mobile can blow ~20 MB on
    // its own and trigger iOS Safari to discard the tab during file pick.
    const viewport = page.getViewport({ scale: 0.25 });
    canvas = document.createElement('canvas');
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return '';
    await page.render({ canvasContext: ctx, viewport }).promise;
    const dataUrl = canvas.toDataURL('image/jpeg', 0.65);
    return dataUrl;
  } catch {
    return '';
  } finally {
    // Explicitly drop the page ref + zero out the canvas so the render
    // buffer is eligible for GC before we move on to text extraction.
    try { page?.cleanup(); } catch { /* ignore */ }
    if (canvas) { canvas.width = 0; canvas.height = 0; }
  }
};

const formatRelative = (ts: number) => {
  const diff = (Date.now() - ts) / 1000;
  if (diff < 60) return 'Just now';
  if (diff < 3600) return `${Math.floor(diff / 60)} min ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} h ago`;
  return `${Math.floor(diff / 86400)} d ago`;
};

const estimateMinutes = (totalSentences: number, fromIndex: number, speed: number) => {
  const remaining = Math.max(0, totalSentences - fromIndex);
  // ~6s per sentence average at 1x
  const seconds = (remaining * 6) / Math.max(speed, 0.5);
  return Math.max(1, Math.round(seconds / 60));
};

export const Icon: React.FC<{ name: string; className?: string }> = ({ name, className }) => (
  <span className={`material-symbols-outlined ${className ?? ''}`}>{name}</span>
);

/* ==================================================================== */
/* App                                                                   */
/* ==================================================================== */
export default function App() {
  const [view, setView] = useState<ViewName>(() => {
    return (localStorage.getItem('aa-active-view') as ViewName) || 'dashboard';
  });
  const [documents, setDocuments] = useState<Document[]>([]);
  const [activeDocId, setActiveDocId] = useState<string | null>(() => {
    return localStorage.getItem('aa-active-doc-id');
  });

  // Load local library immediately, then merge with the local server so
  // documents added on Mac automatically appear on Phone (and vice versa).
  useEffect(() => {
    let active = true;
    const syncActiveIndex = (docs: Document[]) => {
      const activeId = localStorage.getItem('aa-active-doc-id');
      if (activeId) {
        const doc = docs.find((d) => d.id === activeId);
        if (doc) setCurrentIndex(doc.lastReadIndex);
      }
    };
    getAllDocuments().then((docs) => {
      if (!active) return;
      setDocuments(docs);
      syncActiveIndex(docs);
      return syncLibraryFromServer();
    }).then((merged) => {
      if (!active || !merged) return;
      setDocuments(merged);
      syncActiveIndex(merged);
    }).catch(console.error);
    return () => { active = false; };
  }, []);

  // Persist active session state
  useEffect(() => {
    if (activeDocId) localStorage.setItem('aa-active-doc-id', activeDocId);
    else localStorage.removeItem('aa-active-doc-id');
  }, [activeDocId]);

  useEffect(() => {
    localStorage.setItem('aa-active-view', view);
  }, [view]);
  const [settings, setSettings] = useState<Settings>(() => {
    try {
      const raw = localStorage.getItem('aa-settings');
      const parsed = raw ? { ...DEFAULT_SETTINGS, ...JSON.parse(raw) } : DEFAULT_SETTINGS;
      // Migrate stale voice ids from prior TTS backends (Piper / SpeechSynthesis)
      // to a valid Kokoro voice.
      parsed.voice = normalizeVoiceId(parsed.voice);
      return parsed;
    } catch {
      return DEFAULT_SETTINGS;
    }
  });
  const [totalListenedMin, setTotalListenedMin] = useState<number>(() => {
    const raw = localStorage.getItem('aa-listened-min');
    return raw ? parseInt(raw, 10) || 0 : 0;
  });

  // TTS model state
  const [modelStatus, setModelStatus] = useState<ModelStatus>('idle');
  const [modelProgress, setModelProgress] = useState<TtsProgressEvent | null>(null);
  const [modelError, setModelError] = useState<string | null>(null);

  // Playback state
  const [currentIndex, setCurrentIndex] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [loading, setLoading] = useState(false);
  const [uploadBusy, setUploadBusy] = useState(false);
  const [dropActive, setDropActive] = useState(false);

  // PWA install state — drives the "Install for best mobile experience"
  // CTA. See src/install.ts for platform handling.
  const [install, setInstall] = useState<InstallState | null>(null);
  const [installDismissed, setInstallDismissed] = useState<boolean>(
    () => localStorage.getItem('aa-install-dismissed') === '1'
  );
  useEffect(() => watchInstallState(setInstall), []);

  // AI Summary panel state
  const [showSummaryPanel, setShowSummaryPanel] = useState(false);

  const textContainerRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // Web Audio playback state — replaces the HTMLAudioElement pipeline.
  // See src/player.ts for why this matters for mobile audio quality.
  const playerRef = useRef<WebAudioPlayer | null>(null);
  const currentHandleRef = useRef<PlayHandle | null>(null);
  const isPlayingRef = useRef(false);
  const playbackRateRef = useRef(settings.speed);
  const voiceRef = useRef(settings.voice);
  const activeGenerationId = useRef(0);
  // Armed by updateSettings when the voice changes mid-playback; a
  // settings.voice effect then resumes with the NEW voice.
  const resumeAfterVoiceChangeRef = useRef(false);

  // Cache raw WAV blobs per (docId, sentenceIdx, voice). We store Blob
  // (not blob URL) to avoid leaking object URLs and to let decodeAudioData
  // work on a fresh ArrayBuffer each time.
  const audioCacheRef = useRef<Map<string, Blob | null>>(new Map());
  const PRELOAD_AHEAD_COUNT = 3;
  // Cap resident WAV blobs so a long document (thousands of sentences) can't
  // grow the cache without bound. ~0.2 MB each; 32 ≈ 6 MB and far exceeds the
  // preload window, so the audio around the playhead is never evicted.
  const AUDIO_CACHE_MAX = 32;

  // Bounded AudioBuffer cache so we don't redecode the same sentence.
  // ~0.5 MB per sentence — cap at 12 sentences (~6 MB), LRU-evicted.
  const decodedCacheRef = useRef<Map<string, AudioBuffer>>(new Map());
  const DECODED_CACHE_MAX = 12;

  /* ---------- Full-document download state ---------- */
  // Whole-PDF synthesis is driven by the jobs store (src/jobs.ts):
  // IndexedDB-backed, SSE-streamed, survives refresh/crash. The UI still
  // wants a "this tab just clicked Generate" concept so we can mirror the
  // old inline progress card — we track that via `primaryJobId`, plus a
  // Set of job ids we've already auto-downloaded so `done` triggers the
  // browser save exactly once.
  const [jobsTick, setJobsTick] = useState(0); // bump when store notifies
  const [primaryJobId, setPrimaryJobId] = useState<string | null>(null);
  const [storedMb, setStoredMb] = useState<number>(0);
  const downloadedRef = useRef<Set<string>>(
    (() => {
      try {
        const parsed: unknown = JSON.parse(localStorage.getItem('aa-downloaded-jobs') ?? '[]');
        return new Set<string>(
          Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [],
        );
      } catch {
        return new Set<string>();
      }
    })()
  );
  // Legacy (in-browser fallback path) export state — only used if we ever
  // bring back the Vercel/browser-only build. Unused on the local server.
  const exportCancelRef = useRef(false);

  // LAN URL for QR code + backend capability flags (fastTts, mlxGpu, ffmpeg)
  // fetched from /api/health. Retries briefly on boot in case the Node server
  // is still binding while Vite opens the tab.
  const [lanUrl, setLanUrl] = useState<string | null>(null);
  const [serverCaps, setServerCaps] = useState<{
    available: boolean;
    fastTts: boolean;
    mlxGpu: boolean;
    ffmpeg: boolean;
  }>({ available: false, fastTts: false, mlxGpu: false, ffmpeg: false });
  const [jobsReady, setJobsReady] = useState(false);

  // Subscribe to the jobs store. resumeAll() reconnects any running jobs
  // persisted last session AND imports completed/active jobs from the server
  // so Mac ↔ Phone share the same Audio Jobs list.
  useEffect(() => {
    let mounted = true;
    const unsub = subscribeJobs(() => { if (mounted) setJobsTick((t) => t + 1); });
    resumeAllJobs()
      .catch((err) => console.warn('[jobs] resumeAll failed', err))
      .finally(() => {
        if (!mounted) return;
        // Mark jobs that were ALREADY completed before this tab loaded so
        // opening the app on a phone doesn't spam automatic downloads for
        // historical audiobooks.
        let changed = false;
        for (const j of listJobs()) {
          if (j.status === 'done' && !downloadedRef.current.has(j.id)) {
            downloadedRef.current.add(j.id);
            changed = true;
          }
        }
        if (changed) {
          try {
            localStorage.setItem('aa-downloaded-jobs', JSON.stringify([...downloadedRef.current]));
          } catch {}
        }
        setJobsReady(true);
      });
    return () => { mounted = false; unsub(); };
  }, []);

  // Probe /api/health on mount to discover server capabilities & LAN IP.
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const probe = async (attempt: number) => {
      try {
        const res = await fetch(apiUrl('/api/health'));
        if (!isJsonResponse(res)) throw new Error('non-json health response');
        const data = (await res.json()) as {
          lanIp?: string | null;
          fastTts?: boolean;
          mlxGpu?: boolean;
          ffmpeg?: boolean;
        };
        if (cancelled) return;
        setServerCaps({
          available: true,
          fastTts: Boolean(data.fastTts),
          mlxGpu: Boolean(data.mlxGpu),
          ffmpeg: Boolean(data.ffmpeg),
        });
        const host = window.location.hostname;
        const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
        if (!isLoopback) {
          setLanUrl(window.location.origin);
        } else if (data.lanIp) {
          const port = window.location.port ? `:${window.location.port}` : '';
          setLanUrl(`http://${data.lanIp}${port}`);
        }
      } catch {
        if (!cancelled && attempt < 3) {
          timer = setTimeout(() => { void probe(attempt + 1); }, 2000);
        }
      }
    };

    void probe(0);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, []);

  const jobs = useMemo(() => listJobs(), [jobsTick]);
  const primaryJob = useMemo(
    () => (primaryJobId ? jobs.find((j) => j.id === primaryJobId) ?? null : null),
    [jobs, primaryJobId],
  );

  // Refresh stored-MB counter ONLY when Settings is open (and not on every
  // chunk progress tick — scanning the entire IDB pcm store on every chunk was
  // O(N^2) disk I/O on large books).
  const jobsCountAndStatus = useMemo(
    () => jobs.map((j) => `${j.id}:${j.status}`).join(','),
    [jobs],
  );
  useEffect(() => {
    if (view !== 'settings') return;
    totalStoredBytes().then(b => setStoredMb(b / 1024 / 1024)).catch(() => {});
  }, [view, jobsCountAndStatus]);

  // Auto-download when a running job finishes — once per job-id.
  // Waits until initial resumeAll() finishes so pre-existing completed jobs
  // synced from the server don't trigger surprise downloads on boot.
  useEffect(() => {
    if (!jobsReady) return;
    for (const j of jobs) {
      if (j.status === 'done' && !downloadedRef.current.has(j.id)) {
        downloadedRef.current.add(j.id);
        try {
          localStorage.setItem('aa-downloaded-jobs',
            JSON.stringify([...downloadedRef.current]));
        } catch {}
        // Fire-and-forget; downloadJob re-opens a transaction to IDB, so
        // this is safe outside the render loop.
        downloadTtsJob(j.id, settings.preferredFormat).catch((err) => {
          console.warn('[jobs] downloadJob failed', err);
        });
      }
    }
  }, [jobs, jobsReady, settings.preferredFormat]);

  // `exporting` / `exportProgress` shape kept for the existing ExportAudioCard
  // so its inline progress UI continues to work unchanged. Derived live from
  // the primary job rather than a separate state machine.
  const exporting = primaryJob
    ? primaryJob.status === 'running' || primaryJob.status === 'paused'
    : false;
  const exportProgress: ExportProgress | null = primaryJob
    ? {
        done: primaryJob.completedCount,
        total: primaryJob.totalSentences,
        fraction: Math.min(1, primaryJob.completedCount / Math.max(1, primaryJob.totalSentences)),
        currentText: primaryJob.sentences[Math.max(0, primaryJob.completedCount - 1)],
        audioSeconds: primaryJob.audioSeconds ?? 0,
      }
    : null;

  const getPlayer = useCallback(() => {
    if (!playerRef.current) playerRef.current = new WebAudioPlayer();
    return playerRef.current;
  }, []);

  const activeDoc = useMemo(
    () => documents.find(d => d.id === activeDocId) || null,
    [documents, activeDocId]
  );
  const textChunks = activeDoc?.textChunks ?? [];

  /* -------- Lazy voice loader --------
   * Kokoro weights are ~85 MB on disk and larger resident in RAM once
   * the model is initialized. We do NOT load it on mount — we defer until
   * the first user action that needs audio (preview play, or generate
   * file). On iOS Safari, eagerly loading a large model behind a file
   * picker can trigger a tab-discard ("refresh") under memory pressure.
   */
  const loadVoice = useCallback((voiceId: string, backendMode?: TTSBackendMode) => {
    const engine = TTSEngine.getInstance();
    // Apply mode before loading so the probe logic uses the correct backend.
    if (backendMode !== undefined) engine.setMode(backendMode);
    setModelError(null);
    return engine
      .loadVoice(
        normalizeVoiceId(voiceId),
        (p) => setModelProgress(p),
        (s) => { setModelStatus(s); if (s === 'ready') setModelProgress(null); },
      )
      .catch((err: Error) => {
        setModelError(err.message);
        setModelStatus('error');
      });
  }, []);

  /** Ensure the current voice is ready. No-op if already loaded. */
  const ensureVoiceReady = useCallback(async () => {
    const engine = TTSEngine.getInstance();
    if (engine.getStatus() === 'ready' && engine.getCurrentVoiceId() === normalizeVoiceId(settings.voice)) return;
    await loadVoice(settings.voice, settings.ttsBackend);
  }, [settings.voice, settings.ttsBackend, loadVoice]);

  /* -------- MediaSession (lock-screen + hardware controls) --------
   * Installed PWAs on iOS show these as lock-screen transport controls,
   * and Android exposes them in the notification shade and on Bluetooth
   * headphones. They also keep the tab/app audible when the screen locks
   * — without this the OS pauses our audio after a few seconds.
   */
  const updateMediaSession = useCallback(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    ms.metadata = new MediaMetadata({
      title: activeDoc?.name?.replace(/\.pdf$/i, '') ?? 'Auditory Architect',
      artist: VOICES.find((v) => v.id === settings.voice)?.name ?? 'Kokoro',
      album: 'Auditory Architect',
      artwork: activeDoc?.thumbnail
        ? [{ src: activeDoc.thumbnail, sizes: '256x256', type: 'image/jpeg' }]
        : undefined,
    });
    ms.playbackState = isPlaying ? 'playing' : 'paused';
   
  }, [activeDoc?.name, activeDoc?.thumbnail, settings.voice, isPlaying]);

  useEffect(() => { updateMediaSession(); }, [updateMediaSession]);

  /* -------- persistence & live rate sync -------- */
  useEffect(() => {
    try { localStorage.setItem('aa-settings', JSON.stringify(settings)); } catch {}
    playbackRateRef.current = settings.speed;
    // Live rate change: applies to currently-playing and scheduled sources.
    // (At 1x this is a no-op; at >1x pitch rises mildly — trade-off for
    // clean mobile audio, see src/player.ts.)
    playerRef.current?.setRate(settings.speed);
    // When the voice changes, invalidate the sentence cache. We do NOT
    // proactively load the new voice here — lazy-load on next play keeps
    // mobile memory pressure in check.
    if (voiceRef.current !== settings.voice) {
      voiceRef.current = settings.voice;
      audioCacheRef.current.clear();
      decodedCacheRef.current.clear();
    }
  }, [settings]);

  // Bound memory across documents: the sentence audio caches are keyed by
  // (voice, docId, idx), so switching documents would otherwise leave the
  // previous doc's WAV blobs resident indefinitely. Clear on switch — the
  // newly-active doc re-fetches its audio on demand.
  useEffect(() => {
    audioCacheRef.current.clear();
    decodedCacheRef.current.clear();
  }, [activeDocId]);

  useEffect(() => {
    localStorage.setItem('aa-listened-min', String(totalListenedMin));
  }, [totalListenedMin]);

  /* -------- scroll active sentence into view -------- */
  useEffect(() => {
    if (!settings.autoScroll || view !== 'reader') return;
    const el = textContainerRef.current?.querySelector('.active-text');
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [currentIndex, settings.autoScroll, view]);

  /* -------- playback primitives -------- */
  const haltPlayback = useCallback(() => {
    // Monotonic counter (not Date.now(), which collides within a millisecond)
    // so every generation is unique and stale async playback chains reliably
    // detect they've been superseded.
    activeGenerationId.current += 1;
    isPlayingRef.current = false;
    setIsPlaying(false);
    setLoading(false);
    currentHandleRef.current?.stop();
    currentHandleRef.current = null;
    playerRef.current?.stopAll();
  }, []);

  const cacheKey = (docId: string, idx: number) => `${voiceRef.current}|${docId}:${idx}`;

  /** Synthesize (and cache) a sentence as a raw WAV Blob. */
  const fetchAudioBlob = async (text: string): Promise<Blob | null> => {
    try {
      const engine = TTSEngine.getInstance();
      return await engine.generate(text);
    } catch (err) {
      console.warn('[TTS] generate error:', err);
      return null;
    }
  };

  /**
   * Decode + cache an AudioBuffer. LRU-evict when the cache is full so
   * long documents don't blow out memory (each AudioBuffer is ~0.5 MB).
   */
  const getDecodedBuffer = async (key: string, blob: Blob): Promise<AudioBuffer | null> => {
    const cached = decodedCacheRef.current.get(key);
    if (cached) {
      // Bump to "most recently used" by reinserting.
      decodedCacheRef.current.delete(key);
      decodedCacheRef.current.set(key, cached);
      return cached;
    }
    try {
      const buffer = await getPlayer().decode(blob);
      // Evict oldest if over cap
      if (decodedCacheRef.current.size >= DECODED_CACHE_MAX) {
        const firstKey = decodedCacheRef.current.keys().next().value;
        if (firstKey) decodedCacheRef.current.delete(firstKey);
      }
      decodedCacheRef.current.set(key, buffer);
      return buffer;
    } catch (err) {
      console.warn('[Player] decode failed:', err);
      return null;
    }
  };

  /** Store a WAV blob, evicting the oldest entries past AUDIO_CACHE_MAX. */
  const cacheAudioBlob = (key: string, blob: Blob) => {
    audioCacheRef.current.set(key, blob);
    // Oldest entries (front of the insertion-ordered Map) are sentences
    // already played under forward playback, so evicting them is safe; a
    // backward seek just re-fetches.
    while (audioCacheRef.current.size > AUDIO_CACHE_MAX) {
      const oldest = audioCacheRef.current.keys().next().value;
      if (oldest === undefined || oldest === key) break;
      audioCacheRef.current.delete(oldest);
    }
  };

  const preloadSentences = (docId: string, startIndex: number, chunks: string[]) => {
    for (let i = startIndex; i <= startIndex + PRELOAD_AHEAD_COUNT && i < chunks.length; i++) {
      const k = cacheKey(docId, i);
      if (!audioCacheRef.current.has(k)) {
        audioCacheRef.current.set(k, null);
        const prefetchGenId = activeGenerationId.current;
        fetchAudioBlob(chunks[i]).then((blob) => {
          if (activeGenerationId.current !== prefetchGenId) return;
          if (blob) cacheAudioBlob(k, blob);
          else audioCacheRef.current.delete(k);
        });
      }
    }
  };

  const playSentence = async (
    docId: string,
    chunks: string[],
    index: number,
    genId: number
  ) => {
    if (index >= chunks.length) { haltPlayback(); return; }
    setCurrentIndex(index);
    setLoading(true);

    // Fetch the raw WAV blob (may need to synthesize).
    const key = cacheKey(docId, index);
    let blob = audioCacheRef.current.get(key) ?? null;
    if (!blob) {
      blob = await fetchAudioBlob(chunks[index]);
      if (genId !== activeGenerationId.current) return;
      if (blob) cacheAudioBlob(key, blob);
    }
    if (genId !== activeGenerationId.current) return;
    if (!blob) { haltPlayback(); return; }

    // Decode to an AudioBuffer and schedule on the Web Audio graph.
    const buffer = await getDecodedBuffer(key, blob);
    if (genId !== activeGenerationId.current) return;
    if (!buffer) { haltPlayback(); return; }

    // Stop the previous source before scheduling the next — we only want
    // one sentence playing at a time (the scheduler handles gaplessness,
    // but on a skip/seek we also arrive here and need to preempt).
    currentHandleRef.current?.stop();

    const handle = await getPlayer().play(buffer, () => {
      if (genId === activeGenerationId.current && isPlayingRef.current) {
        playSentence(docId, chunks, index + 1, genId);
      }
    });
    currentHandleRef.current = handle;
    setLoading(false);
    preloadSentences(docId, index + 1, chunks);

    setDocuments((docs) =>
      docs.map((d) => (d.id === docId ? { ...d, lastReadIndex: index } : d))
    );
    updateLibraryProgress(docId, index).catch(console.error);
    void pushProgressToServer(docId, index);
  };

  const playFromIndex = (index: number) => {
    if (!activeDoc) return;
    // iOS gesture-window unlock MUST be synchronous. Anything after the
    // first `await` on iOS loses the gesture, so prime the AudioContext
    // here before haltPlayback / ensureVoiceReady can yield the thread.
    getPlayer().unlock();
    haltPlayback();
    const genId = (activeGenerationId.current += 1);
    isPlayingRef.current = true;
    setIsPlaying(true);
    // Kick off voice load (no-op if ready). playSentence waits on loading
    // state via fetchAudioUrl → engine.generate, which throws until ready;
    // ensureVoiceReady gates that.
    ensureVoiceReady().then(() => {
      // User may have paused while the model was downloading
      if (activeGenerationId.current !== genId) return;
      playSentence(activeDoc.id, activeDoc.textChunks, index, genId);
    });
  };

  const togglePlayPause = () => {
    if (!activeDoc) return;
    // Prime iOS AudioContext unlock within the user gesture — must run
    // BEFORE any await (voice download can take 10–30 s, well past the
    // gesture-validity window). Idempotent after the first call.
    getPlayer().unlock();
    // During voice download, isPlayingRef is already true (set eagerly in
    // playFromIndex), so pressing the button again cleanly halts the
    // pending ensureVoiceReady().then() by bumping activeGenerationId.
    if (isPlayingRef.current) haltPlayback();
    else playFromIndex(currentIndex);
  };

  const stepBy = (delta: number) => {
    if (!activeDoc) return;
    const next = Math.max(0, Math.min(activeDoc.totalSentences - 1, currentIndex + delta));
    if (isPlayingRef.current) playFromIndex(next);
    else setCurrentIndex(next);
  };

  /* -------- Wire MediaSession action handlers --------
   * Must re-register when the callbacks' closed-over state (activeDoc,
   * currentIndex, settings.voice) changes, because the handlers capture
   * these via closure.
   */
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    const safeSet = (action: MediaSessionAction, handler: (() => void) | null) => {
      try { ms.setActionHandler(action, handler as any); } catch { /* unsupported — ignore */ }
    };
    safeSet('play', () => togglePlayPause());
    safeSet('pause', () => togglePlayPause());
    safeSet('previoustrack', () => stepBy(-1));
    safeSet('nexttrack', () => stepBy(1));
    safeSet('seekbackward', () => stepBy(-1));
    safeSet('seekforward', () => stepBy(1));
    return () => {
      safeSet('play', null);
      safeSet('pause', null);
      safeSet('previoustrack', null);
      safeSet('nexttrack', null);
      safeSet('seekbackward', null);
      safeSet('seekforward', null);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeDocId, currentIndex, settings.voice]);

  /* -------- upload handling --------
   * Mobile memory discipline: on iOS Safari the tab can be discarded while
   * the file picker is open. We keep the upload path as lean as possible:
   *   - release the raw ArrayBuffer once pdf.js has it
   *   - generate thumbnail BEFORE extracting full text so the heavier
   *     text-content work isn't holding a canvas alive too
   *   - `pdf.destroy()` as soon as we have what we need, freeing the
   *     internal worker's page caches
   *   - auto-play is gated on `ensureVoiceReady` (the ~85 MB Kokoro load
   *     happens after the PDF is cleaned up, not on top of it)
   */
  const processFile = async (file: File) => {
    haltPlayback();
    setUploadBusy(true);
    let pdf: any = null;
    try {
      let arrayBuffer: ArrayBuffer | null = await file.arrayBuffer();
      pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
      arrayBuffer = null; // pdf.js has taken ownership — let the GC reclaim it

      // Thumbnail first (small, quick), then stream-extract text and drop
      // each page reference as we go so pdf.js can free its render cache.
      const thumbnail = await generateThumbnail(pdf);

      // Extract pages in parallel batches of 8 for ~3-4x faster parsing of
      // large 300+ page books while keeping memory bounded via page.cleanup().
      const pageTexts: string[] = new Array(pdf.numPages);
      const BATCH_SIZE = 8;
      for (let start = 1; start <= pdf.numPages; start += BATCH_SIZE) {
        const end = Math.min(pdf.numPages, start + BATCH_SIZE - 1);
        const batch: Promise<void>[] = [];
        for (let i = start; i <= end; i++) {
          batch.push((async (pageNum: number) => {
            const page = await pdf.getPage(pageNum);
            const textContent = await page.getTextContent();
            pageTexts[pageNum - 1] = textContent.items.map((item: any) => item.str).join(' ');
            try { page.cleanup(); } catch { /* ignore */ }
          })(i));
        }
        await Promise.all(batch);
      }
      let fullText = pageTexts.join(' ');

      const chunks = fullText.match(/[^.!?]+[.!?]+|\s*[^.!?]+$/g) || [fullText];
      const validChunks = chunks.map(c => c.trim()).filter(c => c.length > 0);
      fullText = ''; // drop reference to the concatenated string

      // Destroy the pdf.js document now that we've extracted everything.
      try { await pdf.destroy(); } catch { /* ignore */ }
      pdf = null;

      const id = `doc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const doc: Document = {
        id,
        name: file.name,
        textChunks: validChunks,
        thumbnail,
        lastReadIndex: 0,
        totalSentences: validChunks.length,
        addedAt: Date.now(),
      };
      setDocuments(ds => [doc, ...ds]);
      putDocument(doc).catch(console.error);
      void pushDocumentToServer(doc);
      setActiveDocId(id);
      setCurrentIndex(0);
      setView('reader');

      if (validChunks.length > 0) {
        // Defer voice load + playback so the view transition commits first.
        // ensureVoiceReady() will pay the ~85 MB cost AFTER the PDF has
        // been torn down, not while both sit in memory.
        setTimeout(() => {
          const genId = (activeGenerationId.current += 1);
          isPlayingRef.current = true;
          setIsPlaying(true);
          ensureVoiceReady().then(() => {
            if (activeGenerationId.current !== genId) return;
            playSentence(id, validChunks, 0, genId);
          });
        }, 60);
      }
    } catch (e) {
      console.error('PDF processing error', e);
      alert('Failed to process file.');
    } finally {
      if (pdf) { try { await pdf.destroy(); } catch { /* ignore */ } }
      setUploadBusy(false);
    }
  };

  const handleFileInput = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    // File-picker selection is still a user gesture on iOS — use it to
    // unlock audio so the auto-play-after-upload path works without a
    // second tap. Idempotent on repeat uploads.
    if (f) getPlayer().unlock();
    if (f) await processFile(f);
  };

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDropActive(false);
    const file = e.dataTransfer.files?.[0];
    if (file && file.type === 'application/pdf') {
      getPlayer().unlock();
      processFile(file);
    }
  };

  const openDoc = (docId: string) => {
    const doc = documents.find(d => d.id === docId);
    if (!doc) return;
    haltPlayback();
    setActiveDocId(docId);
    setCurrentIndex(doc.lastReadIndex);
    setView('reader');
  };

  const handleDeleteDoc = async (id: string) => {
    if (!confirm('Are you sure you want to delete this document?')) return;
    if (id === activeDocId) {
      haltPlayback();
      setActiveDocId(null);
      setCurrentIndex(0);
    }
    setDocuments(ds => ds.filter(d => d.id !== id));
    await deleteLibraryDocument(id);
    void deleteDocumentFromServer(id);
  };

  const updateSettings = (patch: Partial<Settings>) => {
    // Voice changes invalidate cache + reload model (handled in the settings
    // effect). If the user was playing, restart the current sentence once
    // the new voice is ready.
    const voiceChanged = patch.voice !== undefined && patch.voice !== settings.voice;
    const backendChanged = patch.ttsBackend !== undefined && patch.ttsBackend !== settings.ttsBackend;
    const wasPlaying = isPlayingRef.current;
    if (voiceChanged && wasPlaying) haltPlayback();
    if (backendChanged && wasPlaying) haltPlayback();
    setSettings((s) => ({ ...s, ...patch }));
    if (backendChanged) {
      // Reset engine with the new mode so the next loadModel() call uses
      // the correct backend. Also clear caches to avoid stale audio from
      // a previous backend route.
      const engine = TTSEngine.getInstance();
      engine.setMode(patch.ttsBackend!);
      engine.reset();
      audioCacheRef.current.clear();
      decodedCacheRef.current.clear();
      setModelStatus('idle');
      setModelProgress(null);
      setModelError(null);
    }
    if (voiceChanged && wasPlaying) {
      // Defer the resume to the settings.voice effect below. Doing it inline
      // here captures the OLD settings.voice in playFromIndex's closure, so
      // ensureVoiceReady would reload the previous voice and cache its audio
      // under the new voice's key. The effect runs after settings updates, so
      // playback resumes with the voice the user actually selected.
      resumeAfterVoiceChangeRef.current = true;
    }
  };

  // Resume a mid-playback voice change once settings.voice has updated, so the
  // playback path (ensureVoiceReady / cacheKey) reads the new voice. Only
  // fires when updateSettings armed it during active playback.
  useEffect(() => {
    if (!resumeAfterVoiceChangeRef.current) return;
    resumeAfterVoiceChangeRef.current = false;
    playFromIndex(currentIndex);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.voice]);

  const handleDeleteModel = async () => {
    haltPlayback();
    await deleteModelFromStorage();
    // Cache entries are Blobs (we moved off object URLs when Web Audio
    // replaced HTMLAudioElement). GC reclaims them once the map clears.
    audioCacheRef.current.clear();
    decodedCacheRef.current.clear();
    TTSEngine.getInstance().reset();
    setModelStatus('idle');
    setModelProgress(null);
    setModelError(null);
    // Don't auto-re-download — the next play() will fetch on demand.
  };

  const triggerUpload = () => fileInputRef.current?.click();

  /* -------- Full-document audio export --------
   * Streams the entire PDF through Kokoro one sentence at a time,
   * concatenates the PCM, encodes as WAV, and triggers a browser
   * download. This is the app's primary output — the user then plays
   * the file in their native OS audio app (Apple Music, Files, etc.)
   * where audio quality is never compromised by a browser pipeline.
   */
  /**
   * Kick off a background synthesis job. The server owns the queue and
   * worker pool; the client owns IndexedDB persistence and SSE-driven
   * progress. This call returns as soon as the job record is saved —
   * the user can close the tab, refresh, or switch documents, and the
   * job continues server-side and auto-resumes on next boot.
   *
   * The browser-only fallback (no server) goes through the legacy
   * blocking `exportDocumentAudio` path — Vercel deploy scenarios where
   * there is no Kokoro server to talk to.
   */
  const handleGenerateAudio = async () => {
    if (!activeDoc) return;
    haltPlayback();
    exportCancelRef.current = false;

    // Use the server job-queue if the TTS engine detected a local server
    // (its `serverHealth` flag flipped true during loadModel). Otherwise
    // fall back to the in-process synthesis.
    const engine = TTSEngine.getInstance();
    // Server health was probed during loadModel. If that never happened
    // yet (e.g. user clicked Generate before any preview play) give it a
    // quick kick so isServerBacked() has a chance to be true.
    if (engine.getStatus() === 'idle') {
      try { await engine.loadModel(settings.voice as any); } catch {}
    }
    const hasServer = engine.isServerBacked();

    if (hasServer) {
      try {
        const text = activeDoc.textChunks.join(' ').replace(/\s+/g, ' ').trim();
        const job = await createTtsJob({
          text,
          voice: settings.voice,
          title: activeDoc.name,
          pdfName: activeDoc.name,
          engine: serverCaps.fastTts ? settings.exportEngine : 'kokoro',
        });
        setPrimaryJobId(job.id);
      } catch (err) {
        console.error('[jobs] create failed', err);
        alert(
          err instanceof Error
            ? `Couldn't start audio job: ${err.message}`
            : 'Couldn\'t start audio job.',
        );
      }
      return;
    }

    // --- Legacy browser-only path (no local server). Blocking export. ---
    const localExportProgress = (_p: ExportProgress) => { /* no-op: UI now reads from jobs */ };
    try {
      await ensureVoiceReady();
      if (exportCancelRef.current) return;
      const result = await exportDocumentAudio({
        textChunks: activeDoc.textChunks,
        pdfName: activeDoc.name,
        voiceId: settings.voice,
        onProgress: localExportProgress,
        isCancelled: () => exportCancelRef.current,
      });
      downloadBlob(result.blob, result.filename);
      // Warn only when the run was cut short by a failure — a deliberate
      // cancel is also `partial`, but the user already knows they stopped it.
      if (result.partial && !result.cancelled) {
        alert(
          `Audio generation stopped early${result.error ? ` (${result.error})` : ''}. ` +
          'The downloaded file contains only part of the document.',
        );
      }
    } catch (err) {
      console.error('[export] failed', err);
      alert(
        err instanceof Error
          ? `Audio generation failed: ${err.message}`
          : 'Audio generation failed.',
      );
    } finally {
      exportCancelRef.current = false;
    }
  };

  const handleCancelExport = () => {
    exportCancelRef.current = true;
    if (primaryJobId) {
      cancelTtsJob(primaryJobId).catch((err) =>
        console.warn('[jobs] cancel failed', err),
      );
      setPrimaryJobId(null);
    }
  };

  /* -------- derived view props -------- */
  const activeVoice: VoiceOption =
    VOICES.find((v) => v.id === settings.voice) ?? VOICES[0];
  const progress = activeDoc
    ? Math.round(((currentIndex + 1) / Math.max(1, activeDoc.totalSentences)) * 100)
    : 0;
  const minutesLeft = activeDoc
    ? estimateMinutes(activeDoc.totalSentences, currentIndex, settings.speed)
    : 0;
  const totalMinutes = activeDoc
    ? estimateMinutes(activeDoc.totalSentences, 0, settings.speed)
    : 0;

  /* -------- render -------- */
  return (
    <div className="h-full flex bg-surface text-on-surface font-body">
      <input
        ref={fileInputRef}
        type="file"
        accept="application/pdf"
        className="hidden"
        onChange={handleFileInput}
      />

      {/* Sidebar (desktop only) --------------------------------------- */}
      <aside className="hidden md:flex w-64 shrink-0 h-screen sticky top-0 bg-surface-container-low flex-col py-6 px-4">
        <div className="mb-10 px-2">
          <h1 className="text-xl font-bold tracking-tight font-headline text-on-surface">
            Auditory Architect
          </h1>
          <p className="text-xs text-on-surface-variant font-label mt-0.5">Digital Curator</p>
        </div>
        <nav className="flex-1 space-y-1">
          {NAV_ITEMS.map(item => {
            const active = view === item.id;
            return (
              <button
                key={item.id}
                onClick={() => setView(item.id)}
                className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-full font-label text-sm transition-colors relative ${
                  active
                    ? 'text-secondary font-semibold bg-secondary-container/60'
                    : 'text-on-surface-variant hover:bg-surface-container'
                }`}
              >
                <Icon name={item.icon} className="text-[20px]" />
                <span>{item.label}</span>
                {active && (
                  <span className="absolute right-0 top-1/2 -translate-y-1/2 h-6 w-1 rounded-l-full bg-secondary" />
                )}
              </button>
            );
          })}
        </nav>
        <div className="mt-auto px-2">
          <button
            onClick={triggerUpload}
            disabled={uploadBusy}
            className="w-full py-3 bg-primary-gradient text-on-primary rounded-full font-semibold font-label shadow-ambient hover:scale-[.98] active:scale-[.96] transition-transform disabled:opacity-60 flex items-center justify-center gap-2"
          >
            <Icon name="upload" className="text-[18px]" />
            {uploadBusy ? 'Processing…' : 'Upload PDF'}
          </button>
        </div>
      </aside>

      {/* Main --------------------------------------------------------- */}
      <main className="flex-1 min-w-0 flex flex-col">
        <TopBar
          view={view}
          activeDoc={activeDoc}
          onBackToLibrary={() => setView('library')}
          onUpload={triggerUpload}
          uploadBusy={uploadBusy}
          onSummarize={() => setShowSummaryPanel(true)}
        />

        {/* Model status banner ---------------------------------------- */}
        <ModelStatusBanner
          status={modelStatus}
          progress={modelProgress}
          error={modelError}
          onRetry={() => loadVoice(settings.voice)}
        />

        {/* Extra bottom pad when the mini-player is floating above the nav */}
        <div className={`flex-1 overflow-auto pb-nav ${isPlaying && activeDoc && view !== 'reader' ? 'pb-[152px] md:pb-[96px]' : ''}`}>
          {view === 'dashboard' && (
            <DashboardView
              documents={documents}
              totalListenedMin={totalListenedMin}
              activeVoice={activeVoice}
              onUpload={triggerUpload}
              onBrowseLibrary={() => setView('library')}
              onOpenDoc={openDoc}
              onDeleteDoc={handleDeleteDoc}
              onTogglePlay={togglePlayPause}
              isPlaying={isPlaying}
              activeDocId={activeDocId}
              dropActive={dropActive}
              onDragOver={e => { e.preventDefault(); setDropActive(true); }}
              onDragLeave={() => setDropActive(false)}
              onDrop={onDrop}
              install={install}
              installDismissed={installDismissed}
              onDismissInstall={() => {
                setInstallDismissed(true);
                try { localStorage.setItem('aa-install-dismissed', '1'); } catch {}
              }}
            />
          )}
          {view === 'library' && (
            <LibraryView
              documents={documents}
              onOpenDoc={openDoc}
              onDeleteDoc={handleDeleteDoc}
              onUpload={triggerUpload}
              activeDoc={activeDoc}
              progress={progress}
              minutesLeft={minutesLeft}
              isPlaying={isPlaying}
              onTogglePlay={togglePlayPause}
            />
          )}
          {view === 'reader' && (
            <ReaderView
              activeDoc={activeDoc}
              textChunks={textChunks}
              currentIndex={currentIndex}
              onSentenceClick={playFromIndex}
              textContainerRef={textContainerRef}
              highlightColor={settings.highlightColor}
              isPlaying={isPlaying}
              loading={loading}
              onTogglePlay={togglePlayPause}
              onStep={stepBy}
              progress={progress}
              minutesLeft={minutesLeft}
              totalMinutes={totalMinutes}
              voice={activeVoice}
              speed={settings.speed}
              onSpeedChange={s => updateSettings({ speed: s })}
              onVoiceChange={v => updateSettings({ voice: v })}
              onSliderChange={idx => {
                setCurrentIndex(idx);
                if (isPlayingRef.current) playFromIndex(idx);
              }}
              onUpload={triggerUpload}
              onGenerateAudio={handleGenerateAudio}
              exporting={exporting}
              exportProgress={exportProgress}
              onCancelExport={handleCancelExport}
              exportEngine={settings.exportEngine}
              onExportEngineChange={e => updateSettings({ exportEngine: e })}
              serverAvailable={serverCaps.available}
              fastTtsAvailable={serverCaps.fastTts}
              mlxGpuAvailable={serverCaps.mlxGpu}
            />
          )}
          {view === 'settings' && (
            <SettingsView
              settings={settings}
              onChange={updateSettings}
              modelStatus={modelStatus}
              modelProgress={modelProgress}
              onDeleteModel={handleDeleteModel}
              lanUrl={lanUrl}
              storedMb={storedMb}
              hasTerminalJobs={jobs.some(j => ['done', 'cancelled', 'error'].includes(j.status))}
              fastTtsAvailable={serverCaps.fastTts}
              mlxGpuAvailable={serverCaps.mlxGpu}
            />
          )}
        </div>
      </main>

      {/* Persistent mini-player (when playing, off the reader) -------- */}
      {isPlaying && activeDoc && view !== 'reader' && (
        <MiniPlayer
          doc={activeDoc}
          currentIndex={currentIndex}
          progress={progress}
          minutesLeft={minutesLeft}
          isPlaying={isPlaying}
          onTogglePlay={togglePlayPause}
          onStep={stepBy}
          onOpenReader={() => setView('reader')}
        />
      )}

      {/* Mobile bottom-nav -------------------------------------------- */}
      <BottomNav view={view} onViewChange={setView} />

      {/* AI Summary slide-in panel ------------------------------------ */}
      {showSummaryPanel && activeDoc && (
        <AISummaryPanel
          doc={activeDoc}
          onClose={() => setShowSummaryPanel(false)}
        />
      )}
    </div>
  );
}

/* ==================================================================== */
/* JobsPanel — persistent background-synthesis queue                     */
/* ==================================================================== */
/**
 * Shows every job in the store, running or finished, with pause / resume /
 * download / delete actions. Self-subscribes to the jobs store — it's
 * trivially re-render-safe and avoids prop drilling across four view
 * components. One of the two things the user sees as "the app is still
 * working even if I close this tab."
 */
const JobsPanel: React.FC<{ compact?: boolean }> = ({ compact = false }) => {
  const [, force] = useState(0);
  useEffect(() => subscribeJobs(() => force((t) => t + 1)), []);
  const jobs = listJobs();
  if (jobs.length === 0) return null;

  return (
    <div>
      <div className="flex items-center justify-between mb-3">
        <h3 className="font-headline font-semibold text-lg">
          Audio Jobs
          <span className="ml-2 text-xs font-label text-on-surface-variant">
            {jobs.filter((j) => j.status === 'running').length} running
          </span>
        </h3>
        <span className="text-[11px] font-label text-on-surface-variant">
          Saved to this device — survives refresh
        </span>
      </div>
      <div className="space-y-2">
        {jobs.map((j) => (
          <JobRow key={j.id} job={j} compact={compact} />
        ))}
      </div>
    </div>
  );
};

const JobRow: React.FC<{ job: JobRecord; compact?: boolean }> = ({ job }) => {
  const [mp3Progress, setMp3Progress] = React.useState<number | null>(null);
  const pct = Math.round(
    (job.completedCount / Math.max(1, job.totalSentences)) * 100,
  );
  const statusColor: Record<typeof job.status, string> = {
    running: 'text-secondary',
    paused: 'text-on-surface-variant',
    done: 'text-primary',
    error: 'text-error',
    cancelled: 'text-on-surface-variant',
    interrupted: 'text-error',
  } as const;
  const statusLabel: Record<typeof job.status, string> = {
    running: 'Rendering',
    paused: 'Paused',
    done: 'Ready',
    error: 'Failed',
    cancelled: 'Cancelled',
    interrupted: 'Server stopped',
  } as const;

  return (
    <div className="rounded-2xl bg-surface-container-lowest p-4 shadow-ambient">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="font-label text-sm font-semibold truncate">{job.title}</div>
          <div className="mt-0.5 text-[11px] font-label text-on-surface-variant flex gap-3 flex-wrap">
            <span className={statusColor[job.status]}>{statusLabel[job.status]}</span>
            <span>{job.completedCount} / {job.totalSentences} chunks</span>
            <span>{job.engine === 'fast' ? 'Fast' : job.engine === 'kokoro' ? 'Kokoro' : job.voice}</span>
          </div>
        </div>
        <div className="flex gap-1 shrink-0">
          {job.status === 'running' && (
            <>
              {!job.serverDownload && (
                <button
                  title="Stream WAV to disk as it generates"
                  onClick={() =>
                    streamJobLive(job.id).catch((err) => {
                      if (err.name !== 'AbortError') alert(`Live stream failed: ${err.message}`);
                    })
                  }
                  className="w-8 h-8 rounded-full bg-surface-container-high flex items-center justify-center hover:bg-surface-container transition-colors"
                >
                  <Icon name="download_for_offline" className="text-[16px]" />
                </button>
              )}
              <button
                title="Pause (keeps what's synthesized so far)"
                onClick={() => pauseTtsJob(job.id).catch(() => {})}
                className="w-8 h-8 rounded-full bg-surface-container-high flex items-center justify-center hover:bg-surface-container transition-colors"
              >
                <Icon name="pause" className="text-[16px]" />
              </button>
            </>
          )}
          {(job.status === 'paused' || job.status === 'interrupted') && (
            <button
              title={job.status === 'interrupted' ? 'Restart from the beginning' : 'Resume'}
              onClick={() => resumeTtsJob(job.id).catch((err) =>
                alert(`Couldn't resume: ${err.message}`),
              )}
              className="w-8 h-8 rounded-full bg-surface-container-high flex items-center justify-center hover:bg-surface-container transition-colors"
            >
              <Icon name={job.status === 'interrupted' ? 'restart_alt' : 'play_arrow'} className="text-[16px]" />
            </button>
          )}
          {job.status === 'done' && (
            <>
              <button
                title={mp3Progress !== null ? `Encoding… ${mp3Progress}%` : 'Download MP3 (10x smaller)'}
                disabled={mp3Progress !== null}
                onClick={() => {
                  setMp3Progress(0);
                  downloadTtsJob(job.id, 'mp3', 150, (pct) => setMp3Progress(pct))
                    .catch((err) => alert(`MP3 Download failed: ${err.message}`))
                    .finally(() => setMp3Progress(null));
                }}
                className="w-8 h-8 rounded-full bg-secondary text-on-secondary flex items-center justify-center hover:scale-[.96] transition-transform disabled:opacity-60 disabled:cursor-wait disabled:scale-100 relative overflow-hidden"
              >
                {mp3Progress !== null ? (
                  <>
                    {/* progress fill bar behind the label */}
                    <span
                      className="absolute inset-0 bg-black/20 origin-left transition-transform"
                      style={{ transform: `scaleX(${mp3Progress / 100})` }}
                    />
                    <span className="relative text-[9px] font-bold">{mp3Progress}%</span>
                  </>
                ) : (
                  <span className="text-[9px] font-bold">MP3</span>
                )}
              </button>
              <button
                title="Download WAV (high quality)"
                onClick={() => downloadTtsJob(job.id, 'wav').catch((err) =>
                  alert(`WAV Download failed: ${err.message}`),
                )}
                className="w-8 h-8 rounded-full bg-primary text-on-primary flex items-center justify-center hover:scale-[.96] transition-transform"
              >
                <Icon name="download" className="text-[16px]" />
              </button>
            </>
          )}
          <button
            title="Delete job + audio from this device"
            onClick={() => {
              if (job.status === 'running' || job.status === 'paused') {
                if (!confirm('Cancel and delete this job? Any audio generated so far will be removed from this device.')) return;
              }
              deleteTtsJob(job.id).catch(() => {});
            }}
            className="w-8 h-8 rounded-full bg-surface-container-high flex items-center justify-center hover:bg-error-container transition-colors"
          >
            <Icon name="delete_outline" className="text-[16px]" />
          </button>
        </div>
      </div>
      {(job.status === 'running' || job.status === 'paused' || job.status === 'done') && (
        <div className="mt-3 h-1.5 bg-surface-container-highest rounded-full overflow-hidden">
          <div
            className={`h-full rounded-full transition-all ${job.status === 'done' ? 'bg-primary' : 'bg-secondary'}`}
            style={{ width: `${pct}%` }}
          />
        </div>
      )}
      {job.failedCount > 0 && (
        <div className="mt-2 text-[11px] font-label text-error">
          {job.failedCount} sentence{job.failedCount === 1 ? '' : 's'} failed — download will skip them.
        </div>
      )}
    </div>
  );
};

/* ==================================================================== */
/* Model Status Banner                                                   */
/* ==================================================================== */
/* --------------------------------------------------------------------- */
/* ExportAudioCard                                                        */
/*                                                                         */
/* The headline action of the app: take the loaded PDF and render it to   */
/* a single WAV that the user can save to disk and play anywhere. Renders */
/* either an idle CTA or a live progress panel, depending on state.        */
/* --------------------------------------------------------------------- */
const ExportAudioCard: React.FC<{
  exporting: boolean;
  exportProgress: ExportProgress | null;
  onGenerate: () => void;
  onCancel: () => void;
  totalSentences: number;
  exportEngine: JobEngine;
  onExportEngineChange: (engine: JobEngine) => void;
  serverAvailable: boolean;
  fastTtsAvailable: boolean;
  mlxGpuAvailable: boolean;
}> = ({
  exporting,
  exportProgress,
  onGenerate,
  onCancel,
  totalSentences,
  exportEngine,
  onExportEngineChange,
  serverAvailable,
  fastTtsAvailable,
  mlxGpuAvailable,
}) => {
  // When actively rendering, show progress + cancel.
  if (exporting) {
    const pct = Math.round((exportProgress?.fraction ?? 0) * 100);
    const done = exportProgress?.done ?? 0;
    const total = exportProgress?.total ?? totalSentences;
    const audioSec = Math.round(exportProgress?.audioSeconds ?? 0);
    const mins = Math.floor(audioSec / 60);
    const secs = audioSec % 60;
    return (
      <div className="rounded-2xl p-5 bg-surface-container-lowest shadow-ambient">
        <div className="flex items-center gap-2">
          <Icon name="graphic_eq" className="text-[18px] text-secondary" />
          <span className="font-label text-xs font-semibold tracking-wide uppercase">
            Rendering audio… ({pct}%)
          </span>
        </div>
        <div className="mt-3 text-[11px] font-label text-on-surface-variant flex justify-between">
          <span>{done} / {total} chunks</span>
          <span>{mins}:{secs.toString().padStart(2, '0')} audio</span>
        </div>
        <div className="mt-2 h-1.5 bg-surface-container-highest rounded-full overflow-hidden">
          <div
            className="h-full bg-secondary rounded-full transition-all"
            style={{ width: `${pct}%` }}
          />
        </div>
        {exportProgress?.currentText && (
          <p className="mt-3 text-[11px] text-on-surface-variant italic line-clamp-2">
            "{exportProgress.currentText}"
          </p>
        )}
        <button
          onClick={onCancel}
          className="mt-4 w-full py-2 rounded-full bg-surface-container-low text-on-surface font-label text-xs font-semibold hover:bg-surface-container-high transition-colors"
        >
          Cancel
        </button>
      </div>
    );
  }

  // Idle CTA. Only expose the macOS Fast toggle when the connected server
  // explicitly reports `fastTts: true` from /api/health.
  const isFast = fastTtsAvailable && exportEngine === 'fast';
  const kokoroLabel = mlxGpuAvailable ? 'Kokoro (GPU + CPU)' : 'Kokoro (Neural)';
  const description = isFast
    ? 'macOS native speech across all CPU cores with parallel ffmpeg MP3 encoding (~2–3 min for a 10-hour book, system voice).'
    : mlxGpuAvailable
      ? 'Real Kokoro-82M neural voice accelerated on both your Apple Silicon GPU (MLX) and all CPU cores, streamed straight from disk as MP3/WAV.'
      : serverAvailable
        ? 'Real Kokoro-82M neural voice synthesized on your local server and streamed straight from disk as MP3/WAV.'
        : 'Synthesizes the entire document in-browser with Kokoro-82M and downloads an audio file for offline listening.';
  return (
    <div className="rounded-2xl p-5 bg-primary-container/70 border border-primary/20">
      <div className="flex items-center gap-2">
        <Icon name="download" className="text-[18px] text-primary" />
        <span className="font-label text-xs font-semibold tracking-wide uppercase">
          Take it offline
        </span>
      </div>
      {fastTtsAvailable && (
        <div className="mt-3 flex bg-surface-container-lowest rounded-full p-1">
          {([
            { id: 'kokoro' as const, label: kokoroLabel },
            { id: 'fast' as const, label: 'macOS Fast' },
          ]).map((opt) => (
            <button
              key={opt.id}
              onClick={() => onExportEngineChange(opt.id)}
              className={`flex-1 py-1.5 rounded-full font-label text-[11px] transition-colors ${
                (opt.id === 'fast' ? isFast : !isFast)
                  ? 'bg-primary text-on-primary font-semibold'
                  : 'text-on-surface-variant hover:text-on-surface'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
      )}
      <p className="text-xs text-on-surface-variant mt-2.5 leading-relaxed">
        {description}
      </p>
      <button
        onClick={onGenerate}
        className="mt-4 w-full py-2.5 rounded-full bg-primary text-on-primary font-label text-sm font-semibold flex items-center justify-center gap-2 hover:scale-[.98] transition-transform"
      >
        <Icon name="queue_music" className="text-[18px]" />
        Convert &amp; Download Audio
      </button>
    </div>
  );
};

/* --------------------------------------------------------------------- */
/* InstallPromptCard                                                      */
/*                                                                         */
/* Nudges users on mobile to install the app. See src/install.ts for why  */
/* installed PWAs behave better for audio playback (lock-screen support,  */
/* background audio, no tab-mode memory reclamation).                     */
/* --------------------------------------------------------------------- */
const InstallPromptCard: React.FC<{
  install: InstallState | null;
  dismissed: boolean;
  onDismiss: () => void;
}> = ({ install, dismissed, onDismiss }) => {
  const [installing, setInstalling] = useState(false);
  if (!install) return null;
  if (install.isStandalone) return null;            // already installed
  if (!install.isMobile) return null;               // desktop — low payoff
  if (dismissed && !install.nativePromptAvailable) return null;

  const isIOS = install.platform === 'ios';

  const handleInstall = async () => {
    if (!install.nativePromptAvailable) return;
    setInstalling(true);
    try { await install.triggerInstall(); } finally { setInstalling(false); }
  };

  return (
    <div className="rounded-2xl p-5 md:p-6 bg-primary-container/70 border border-primary/20 relative">
      <button
        onClick={onDismiss}
        aria-label="Dismiss install prompt"
        className="absolute top-3 right-3 w-8 h-8 rounded-full flex items-center justify-center text-on-surface-variant hover:bg-surface-container-lowest/60 transition-colors"
      >
        <Icon name="close" className="text-[18px]" />
      </button>
      <div className="flex items-start gap-3 pr-8">
        <div className="w-10 h-10 rounded-2xl bg-primary/20 text-primary flex items-center justify-center shrink-0">
          <Icon name="install_mobile" className="text-[22px]" />
        </div>
        <div className="flex-1 min-w-0">
          <h3 className="text-base md:text-lg font-headline font-semibold">
            Install for the best audio
          </h3>
          <p className="text-sm text-on-surface-variant mt-1 leading-relaxed">
            {isIOS
              ? 'Installed as a Home Screen app, audio keeps playing when your screen locks and lock-screen controls appear. Tap Share, then choose “Add to Home Screen.”'
              : 'Installed, the app gets lock-screen media controls and keeps playing audio in the background. Much better than a browser tab for audiobook-style listening.'}
          </p>
          {isIOS ? (
            <div className="mt-3 flex items-center gap-2 text-xs font-label text-on-surface-variant">
              <span className="px-2 py-1 rounded-full bg-surface-container-lowest/70 flex items-center gap-1.5">
                <Icon name="ios_share" className="text-[14px]" />
                Share
              </span>
              <Icon name="arrow_forward" className="text-[14px]" />
              <span className="px-2 py-1 rounded-full bg-surface-container-lowest/70">
                Add to Home Screen
              </span>
            </div>
          ) : install.nativePromptAvailable ? (
            <button
              onClick={handleInstall}
              disabled={installing}
              className="mt-3 px-4 py-2 bg-primary text-on-primary rounded-full font-label text-sm font-semibold flex items-center gap-2 hover:scale-[.98] transition-transform disabled:opacity-60"
            >
              <Icon name="download" className="text-[18px]" />
              {installing ? 'Installing…' : 'Install App'}
            </button>
          ) : (
            // Android but Chrome hasn't fired beforeinstallprompt yet — give
            // the user a hint they can still install via the menu.
            <p className="mt-2 text-xs text-on-surface-variant">
              In Chrome's menu (⋮), choose <b>Add to Home screen</b>.
            </p>
          )}
        </div>
      </div>
    </div>
  );
};

const ModelStatusBanner: React.FC<{
  status: ModelStatus;
  progress: TtsProgressEvent | null;
  error: string | null;
  onRetry: () => void;
}> = ({ status, progress, error, onRetry }) => {
  if (status === 'ready' || status === 'idle') return null;

  const pct = progress ? Math.round(progress.fraction * 100) : 0;
  const isLoading = status === 'initializing';

  return (
    <div
      className={`mx-4 mt-2 mb-1 md:mx-8 rounded-2xl px-4 py-3 flex items-center gap-3 text-sm font-label transition-all ${
        isLoading
          ? 'bg-secondary-container text-on-secondary-container'
          : 'bg-error-container text-on-error-container'
      }`}
      role="status"
      aria-live="polite"
    >
      {isLoading ? (
        <>
          <span className="material-symbols-outlined text-[18px] animate-spin" style={{ animationDuration: '1.4s' }}>
            progress_activity
          </span>
          <div className="flex-1 min-w-0">
            <div className="font-medium leading-snug">
              {pct === 0 ? 'Loading voice model…' : `Downloading voice — ${pct}%`}
            </div>
            {progress && progress.file && (
              <div className="text-xs opacity-70 truncate mt-0.5">{progress.file}</div>
            )}
            {pct > 0 && (
              <div className="mt-1.5 h-1 rounded-full bg-black/10 overflow-hidden">
                <div
                  className="h-full rounded-full bg-secondary transition-all duration-300"
                  style={{ width: `${pct}%` }}
                />
              </div>
            )}
          </div>
          <div className="text-xs font-semibold shrink-0 opacity-70">
            {pct > 0 ? `${pct}%` : '…'}
          </div>
        </>
      ) : (
        <>
          <span className="material-symbols-outlined text-[18px]">error_outline</span>
          <div className="flex-1 min-w-0">
            <div className="font-medium">Voice model failed to load</div>
            {error && <div className="text-xs opacity-70 truncate mt-0.5">{error}</div>}
          </div>
          <button
            onClick={onRetry}
            className="shrink-0 px-3 py-1.5 rounded-full bg-secondary text-on-secondary text-xs font-semibold hover:opacity-90 active:scale-95 transition"
          >
            Retry
          </button>
        </>
      )}
    </div>
  );
};

/* ==================================================================== */
/* Bottom Nav (mobile)                                                   */
/* ==================================================================== */
const BottomNav: React.FC<{
  view: ViewName;
  onViewChange: (v: ViewName) => void;
}> = ({ view, onViewChange }) => {
  return (
    <nav
      className="md:hidden fixed bottom-0 left-0 right-0 bg-surface-container-low/95 backdrop-blur-lg z-40 safe-bottom" role="navigation"
      style={{ height: 'calc(var(--bottom-nav-h) + var(--safe-bottom))' }}
    >
      <div className="h-[var(--bottom-nav-h)] flex items-stretch">
        {NAV_ITEMS.map(item => {
          const active = view === item.id;
          return (
            <button
              key={item.id}
              onClick={() => onViewChange(item.id)}
              className={`flex-1 flex flex-col items-center justify-center gap-0.5 font-label text-[10px] transition-colors ${
                active ? 'text-secondary' : 'text-on-surface-variant'
              }`}
            >
              <Icon
                name={item.icon}
                className={`text-[22px] ${active ? 'font-semibold' : ''}`}
              />
              <span className="tracking-wide">{item.label}</span>
            </button>
          );
        })}
      </div>
    </nav>
  );
};

/* ==================================================================== */
/* Top Bar                                                               */
/* ==================================================================== */
const TopBar: React.FC<{
  view: ViewName;
  activeDoc: Document | null;
  onBackToLibrary: () => void;
  onUpload: () => void;
  uploadBusy: boolean;
  onSummarize: () => void;
}> = ({ view, activeDoc, onBackToLibrary, onUpload, uploadBusy, onSummarize }) => {
  return (
    <header
      className="flex items-center gap-3 md:gap-4 px-4 md:px-8 bg-surface safe-top"
      style={{ minHeight: 'calc(56px + var(--safe-top))' }}
    >
      {view === 'reader' ? (
        <button
          onClick={onBackToLibrary}
          className="flex items-center gap-2 text-on-surface-variant hover:text-on-surface transition-colors font-label text-sm min-w-0"
        >
          <Icon name="arrow_back" className="text-[20px]" />
          <span className="truncate max-w-[60vw] md:max-w-[400px]">
            {activeDoc?.name ?? 'Reader'}
          </span>
        </button>
      ) : (
        <>
          {/* Mobile logo (sidebar is hidden) */}
          <div className="md:hidden flex items-center gap-2 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-primary-gradient flex items-center justify-center text-on-primary font-bold font-headline text-sm">
              A
            </div>
            <div className="min-w-0">
              <div className="font-headline font-bold text-sm truncate">Auditory Architect</div>
              <div className="font-label text-[10px] text-on-surface-variant -mt-0.5">
                {view === 'dashboard' && 'Dashboard'}
                {view === 'library' && 'Library'}
                {view === 'settings' && 'Settings'}
              </div>
            </div>
          </div>
          {/* Desktop page title */}
          <span className="hidden md:inline font-label text-sm font-medium text-on-surface">
            {view === 'dashboard' && 'Dashboard'}
            {view === 'library' && 'Library'}
            {view === 'settings' && 'Settings'}
          </span>
        </>
      )}

      <div className="flex-1" />

      <div className="hidden md:flex items-center gap-2 bg-surface-container-low rounded-full px-4 py-2 w-72">
        <Icon name="search" className="text-[18px] text-on-surface-variant" />
        <input
          type="text"
          placeholder={view === 'settings' ? 'Search preferences…' : 'Search archives…'}
          className="bg-transparent outline-none text-sm flex-1 font-label placeholder:text-on-surface-variant"
        />
      </div>

      {/* Mobile upload (sidebar CTA is hidden) */}
      <button
        onClick={onUpload}
        disabled={uploadBusy}
        aria-label="Upload PDF"
        className="md:hidden w-10 h-10 rounded-full bg-primary-gradient text-on-primary flex items-center justify-center shadow-ambient active:scale-95 transition-transform disabled:opacity-60"
      >
        <Icon name={uploadBusy ? 'hourglass_top' : 'upload'} className="text-[20px]" />
      </button>

      {/* Summarize button — visible in reader when a doc is loaded */}
      {view === 'reader' && activeDoc && (
        <button
          onClick={onSummarize}
          aria-label="AI Summary"
          title="AI Summary"
          className="w-9 h-9 rounded-full bg-surface-container-low flex items-center justify-center text-on-surface-variant hover:bg-secondary-container hover:text-secondary transition-colors"
        >
          <Icon name="auto_awesome" className="text-[20px]" />
        </button>
      )}

      <button
        className="hidden md:flex w-9 h-9 rounded-full bg-surface-container-low items-center justify-center text-on-surface-variant hover:bg-surface-container transition-colors"
        aria-label="Notifications"
      >
        <Icon name="notifications" className="text-[20px]" />
      </button>
      <div className="w-9 h-9 rounded-full bg-primary-gradient flex items-center justify-center text-on-primary font-label text-sm font-semibold">
        C
      </div>
    </header>
  );
};

/* ==================================================================== */
/* Dashboard                                                             */
/* ==================================================================== */
const DashboardView: React.FC<{
  documents: Document[];
  totalListenedMin: number;
  activeVoice: VoiceOption;
  onUpload: () => void;
  onBrowseLibrary: () => void;
  onOpenDoc: (id: string) => void;
  onDeleteDoc: (id: string) => void;
  onTogglePlay: () => void;
  isPlaying: boolean;
  activeDocId: string | null;
  dropActive: boolean;
  onDragOver: (e: React.DragEvent) => void;
  onDragLeave: () => void;
  onDrop: (e: React.DragEvent) => void;
  install: InstallState | null;
  installDismissed: boolean;
  onDismissInstall: () => void;
}> = ({
  documents,
  totalListenedMin,
  activeVoice,
  onUpload,
  onBrowseLibrary,
  onOpenDoc,
  onDeleteDoc,
  onTogglePlay,
  isPlaying,
  activeDocId,
  dropActive,
  onDragOver,
  onDragLeave,
  onDrop,
  install,
  installDismissed,
  onDismissInstall,
}) => {
  const weeklyGoalH = 20;
  const listenedH = Math.min(weeklyGoalH, totalListenedMin / 60);
  const goalPct = Math.round((listenedH / weeklyGoalH) * 100);
  const recent = documents.slice(0, 3);

  return (
    <div className="p-4 md:p-8 lg:p-12 grid grid-cols-12 gap-4 md:gap-6">
      <div className="col-span-12 lg:col-span-8 space-y-6">
        <div>
          <h2 className="text-2xl md:text-4xl font-headline font-bold tracking-tight">Welcome back, Curator.</h2>
          <p className="text-on-surface-variant mt-2 max-w-md text-sm md:text-base">
            Your library has grown. You have {documents.length} document{documents.length === 1 ? '' : 's'} waiting to be synthesized into audio.
          </p>
        </div>

        <InstallPromptCard
          install={install}
          dismissed={installDismissed}
          onDismiss={onDismissInstall}
        />


        {/* Dropzone */}
        <div
          onDragOver={onDragOver}
          onDragLeave={onDragLeave}
          onDrop={onDrop}
          className={`rounded-2xl p-6 md:p-12 flex flex-col items-center justify-center text-center transition-colors ${
            dropActive ? 'bg-secondary-container' : 'bg-surface-container-low'
          }`}
        >
          <div className="w-16 h-16 rounded-2xl bg-surface-container-lowest flex items-center justify-center mb-5 shadow-ambient">
            <Icon name="upload_file" className="text-[28px] text-secondary" />
          </div>
          <h3 className="text-xl font-headline font-semibold">Architect your auditory experience</h3>
          <p className="text-sm text-on-surface-variant mt-1">
            <span className="hidden md:inline">Drag and drop your PDF here, or </span>
            <span className="md:hidden">Tap </span>
            select a file below. Max 50MB.
          </p>
          <div className="flex gap-3 mt-6">
            <button
              onClick={onUpload}
              className="px-5 py-2.5 bg-secondary text-on-secondary rounded-full font-label text-sm font-semibold flex items-center gap-2 hover:scale-[.98] transition-transform"
            >
              <Icon name="cloud_upload" className="text-[18px]" />
              Select Files
            </button>
            <button
              onClick={onBrowseLibrary}
              className="px-5 py-2.5 bg-surface-container-highest text-on-surface rounded-full font-label text-sm font-semibold hover:bg-surface-container transition-colors"
            >
              Browse Library
            </button>
          </div>
        </div>

        {/* Audio jobs — persistent background queue. Empty-render's null
            if no jobs have ever been started, so this costs nothing on a
            fresh install. */}
        <JobsPanel />

        {/* Recent curations */}
        <div>
          <div className="flex items-center justify-between mb-4">
            <h3 className="font-headline font-semibold text-lg">Recent Curations</h3>
            <button
              onClick={onBrowseLibrary}
              className="text-sm font-label text-secondary hover:underline"
            >
              View All Documents
            </button>
          </div>
          {recent.length === 0 ? (
            <div className="bg-surface-container-low rounded-2xl p-10 text-center text-on-surface-variant font-label text-sm">
              Your uploaded documents will appear here.
            </div>
          ) : (
            <div className="space-y-3">
              {recent.map(doc => {
                const pct = Math.round((doc.lastReadIndex / Math.max(1, doc.totalSentences)) * 100);
                const minsLeft = estimateMinutes(doc.totalSentences, doc.lastReadIndex, 1);
                return (
                  <div
                    key={doc.id}
                    className="bg-surface-container-lowest rounded-2xl p-4 flex items-center gap-4 shadow-ambient hover:shadow-ambient-lg transition-shadow cursor-pointer"
                    onClick={() => onOpenDoc(doc.id)}
                  >
                    <div className="w-14 h-16 rounded-lg bg-surface-container-high overflow-hidden flex items-center justify-center shrink-0">
                      {doc.thumbnail ? (
                        <img src={doc.thumbnail} alt="" className="w-full h-full object-cover" />
                      ) : (
                        <Icon name="picture_as_pdf" className="text-on-surface-variant" />
                      )}
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="font-medium truncate">{doc.name}</div>
                      <div className="text-xs text-on-surface-variant font-label mt-1">
                        Added {formatRelative(doc.addedAt)} • {minsLeft} min left • {pct}% read
                      </div>
                    </div>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenDoc(doc.id);
                        if (doc.id === activeDocId) onTogglePlay();
                      }}
                      className="w-11 h-11 rounded-full bg-secondary text-on-secondary flex items-center justify-center hover:scale-[.97] transition-transform shrink-0"
                    >
                      <Icon
                        name={doc.id === activeDocId && isPlaying ? 'pause' : 'play_arrow'}
                        className="text-[22px]"
                      />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Right column */}
      <div className="col-span-12 lg:col-span-4 space-y-4">
        <div className="bg-surface-container-low rounded-2xl p-5">
          <div className="flex items-start gap-3">
            <div className="w-8 h-8 rounded-lg bg-secondary-container flex items-center justify-center shrink-0">
              <Icon name="lightbulb" className="text-[18px] text-secondary" />
            </div>
            <div>
              <div className="font-semibold font-label text-sm">Pro Tip</div>
              <p className="text-xs text-on-surface-variant mt-1 leading-relaxed">
                Click any sentence in the reader to jump playback there instantly.
              </p>
            </div>
          </div>
        </div>

        <div className="bg-surface-container-low rounded-2xl p-5">
          <div className="font-headline font-semibold">Reading Velocity</div>
          <div className="mt-4">
            <div className="flex justify-between text-[11px] tracking-wider font-label text-on-surface-variant uppercase">
              <span>Weekly Goal</span>
              <span>{goalPct}%</span>
            </div>
            <div className="mt-2 h-2 bg-surface-container-highest rounded-full overflow-hidden">
              <div
                className="h-full bg-secondary rounded-full transition-all"
                style={{ width: `${goalPct}%` }}
              />
            </div>
            <div className="text-xs text-on-surface-variant mt-2 font-label">
              {listenedH.toFixed(1)} of {weeklyGoalH} hours listened this week
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3 mt-5">
            <div>
              <div className="text-2xl font-headline font-bold">{documents.length}</div>
              <div className="text-[10px] tracking-widest uppercase font-label text-on-surface-variant">
                Books Managed
              </div>
            </div>
            <div>
              <div className="text-2xl font-headline font-bold">
                {Math.floor(totalListenedMin / 60)}h
              </div>
              <div className="text-[10px] tracking-widest uppercase font-label text-on-surface-variant">
                Total Listening
              </div>
            </div>
          </div>
        </div>

        <div className="bg-surface-container-low rounded-2xl p-5">
          <div className="font-headline font-semibold">Curated Insights</div>
          <div className="mt-3 space-y-3">
            <div className="bg-surface-container-lowest rounded-xl p-3 text-xs font-label text-on-surface-variant">
              Based on your recent reading patterns, you might enjoy longer-form essays — try a research paper next.
            </div>
            <div className="bg-surface-container-lowest rounded-xl p-3 text-xs font-label text-on-surface-variant">
              A new voice, <span className="text-secondary font-semibold">“Caspian”</span>, is available for analytical narration.
            </div>
          </div>
        </div>

        <div className="bg-surface-container-low rounded-2xl p-5">
          <div className="flex items-center justify-between">
            <div className="font-headline font-semibold">Active Voice</div>
            {activeVoice.tier && (
              <span className="text-[10px] tracking-widest uppercase font-label text-tertiary-container">
                {activeVoice.tier}
              </span>
            )}
          </div>
          <div className="flex items-center gap-3 mt-3">
            <div className="w-10 h-10 rounded-xl bg-secondary-container flex items-center justify-center">
              <Icon name="record_voice_over" className="text-secondary" />
            </div>
            <div>
              <div className="font-semibold">{activeVoice.name}</div>
              <div className="text-xs text-on-surface-variant font-label">{activeVoice.description}</div>
            </div>
          </div>
          <div className="mt-3 h-1.5 bg-surface-container-highest rounded-full overflow-hidden">
            <div className="h-full w-2/3 bg-primary-gradient rounded-full" />
          </div>
        </div>
      </div>
    </div>
  );
};

/* ==================================================================== */
/* Library                                                               */
/* ==================================================================== */
const LibraryView: React.FC<{
  documents: Document[];
  onOpenDoc: (id: string) => void;
  onDeleteDoc: (id: string) => void;
  onUpload: () => void;
  activeDoc: Document | null;
  progress: number;
  minutesLeft: number;
  isPlaying: boolean;
  onTogglePlay: () => void;
}> = ({ documents, onOpenDoc, onDeleteDoc, onUpload, activeDoc, progress, minutesLeft, isPlaying, onTogglePlay }) => {
  const [sort, setSort] = useState<'recent' | 'az' | 'size'>('recent');
  const sorted = useMemo(() => {
    const docs = [...documents];
    if (sort === 'recent') docs.sort((a, b) => b.addedAt - a.addedAt);
    if (sort === 'az')     docs.sort((a, b) => a.name.localeCompare(b.name));
    if (sort === 'size')   docs.sort((a, b) => b.totalSentences - a.totalSentences);
    return docs;
  }, [documents, sort]);

  return (
    <div className="p-4 md:p-8 lg:p-12 space-y-6 md:space-y-8">
      <div className="flex flex-col md:flex-row md:items-end md:justify-between gap-4">
        <div>
          <h2 className="text-2xl md:text-4xl font-headline font-bold tracking-tight">Digital Library</h2>
          <p className="text-on-surface-variant mt-2 max-w-lg text-sm md:text-base">
            Your curated collection of cognitive artifacts, ready for conversion.
          </p>
        </div>
        <div className="self-start md:self-auto flex bg-surface-container-low rounded-full p-1 font-label text-xs">
          {(['recent', 'az', 'size'] as const).map(k => (
            <button
              key={k}
              onClick={() => setSort(k)}
              className={`px-4 py-2 rounded-full transition-colors ${
                sort === k
                  ? 'bg-surface-container-lowest text-on-surface shadow-ambient'
                  : 'text-on-surface-variant hover:text-on-surface'
              }`}
            >
              {k === 'recent' ? 'Recent' : k === 'az' ? 'A–Z' : 'Size'}
            </button>
          ))}
        </div>
      </div>

      {/* Now Reading hero */}
      {activeDoc ? (
        <div className="bg-surface-container-lowest rounded-2xl p-6 shadow-ambient grid grid-cols-12 gap-6">
          <div className="col-span-12 md:col-span-3 flex justify-center">
            <div className="w-40 h-52 rounded-xl overflow-hidden shadow-ambient-lg bg-surface-container-high">
              {activeDoc.thumbnail ? (
                <img src={activeDoc.thumbnail} alt="" className="w-full h-full object-cover" />
              ) : (
                <div className="w-full h-full flex items-center justify-center text-on-surface-variant">
                  <Icon name="picture_as_pdf" />
                </div>
              )}
            </div>
          </div>
          <div className="col-span-12 md:col-span-6 flex flex-col">
            <span className="text-[10px] tracking-widest uppercase font-label text-tertiary-container font-bold">
              Now Reading
            </span>
            <h3 className="text-2xl font-headline font-bold mt-2 leading-snug line-clamp-2 break-words">{activeDoc.name}</h3>
            <p className="text-on-surface-variant text-sm mt-2 leading-relaxed">
              {activeDoc.textChunks[0]?.slice(0, 180)}…
            </p>
            <div className="mt-auto pt-4">
              <div className="flex justify-between text-[11px] tracking-wider font-label text-on-surface-variant uppercase">
                <span>Reading Progress</span>
                <span>{progress}%</span>
              </div>
              <div className="mt-2 h-2 bg-surface-container-highest rounded-full overflow-hidden">
                <div className="h-full bg-secondary rounded-full" style={{ width: `${progress}%` }} />
              </div>
            </div>
          </div>
          <div className="col-span-12 md:col-span-3 flex flex-col gap-2 justify-center">
            <button
              onClick={onTogglePlay}
              className="w-full py-3 rounded-full bg-secondary text-on-secondary font-label text-sm font-semibold flex items-center justify-center gap-2 hover:scale-[.98] transition-transform"
            >
              <Icon name={isPlaying ? 'pause' : 'play_arrow'} className="text-[20px]" />
              {isPlaying ? 'Pause' : 'Continue Reading'}
            </button>
            <button
              onClick={() => onOpenDoc(activeDoc.id)}
              className="w-full py-3 rounded-full bg-surface-container-highest text-on-surface font-label text-sm font-semibold hover:bg-surface-container transition-colors"
            >
              Details
            </button>
            <div className="text-xs text-on-surface-variant font-label text-center mt-1">
              {minutesLeft} min remaining
            </div>
          </div>
        </div>
      ) : (
        <div className="bg-surface-container-low rounded-2xl p-10 text-center">
          <h3 className="font-headline font-semibold text-lg">No document selected</h3>
          <p className="text-sm text-on-surface-variant mt-1 font-label">
            Pick one from your uploads below, or add a new PDF.
          </p>
        </div>
      )}

      {/* Recent uploads grid */}
      <div>
        <div className="flex items-center justify-between mb-4">
          <h3 className="font-headline font-semibold text-lg">Recent Uploads</h3>
        </div>
        {sorted.length === 0 && (
          <div className="col-span-full text-center py-8 text-on-surface-variant font-label text-sm">
            No documents yet — upload a PDF to get started.
          </div>
        )}
        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4">
          {sorted.map(doc => {
            const pct = Math.round((doc.lastReadIndex / Math.max(1, doc.totalSentences)) * 100);
            return (
              <button
                key={doc.id}
                onClick={() => onOpenDoc(doc.id)}
                className="text-left bg-surface-container-lowest rounded-2xl p-3 shadow-ambient hover:shadow-ambient-lg transition-shadow group"
              >
                <div className="aspect-[3/4] rounded-xl overflow-hidden bg-surface-container-high mb-3 relative">
                  {doc.thumbnail ? (
                    <img src={doc.thumbnail} alt="" className="w-full h-full object-cover" />
                  ) : (
                    <div className="w-full h-full flex items-center justify-center text-on-surface-variant">
                      <Icon name="picture_as_pdf" />
                    </div>
                  )}
                  <div className="absolute inset-x-0 bottom-0 h-1 bg-surface-container-highest">
                    <div className="h-full bg-secondary" style={{ width: `${pct}%` }} />
                  </div>
                </div>
                <div className="text-sm font-medium line-clamp-2 pr-6 relative">
                  {doc.name}
                  <button
                    onClick={(e) => { e.stopPropagation(); onDeleteDoc(doc.id); }}
                    className="absolute -right-1 -top-1 w-7 h-7 rounded-full flex items-center justify-center text-on-surface-variant hover:bg-error-container hover:text-on-error-container transition-colors opacity-0 group-hover:opacity-100"
                    aria-label="Delete document"
                  >
                    <Icon name="close" className="text-[16px]" />
                  </button>
                </div>
                <div className="text-[11px] text-on-surface-variant font-label mt-1">
                  Added {formatRelative(doc.addedAt)}
                </div>
              </button>
            );
          })}
          <button
            onClick={onUpload}
            className="min-h-[180px] rounded-2xl bg-surface-container-low flex flex-col items-center justify-center text-on-surface-variant hover:bg-surface-container transition-colors font-label text-sm gap-2"
          >
            <Icon name="add_circle" className="text-[32px] text-secondary" />
            Add New PDF
          </button>
        </div>
      </div>
    </div>
  );
};

/* ==================================================================== */
/* Reader                                                                */
/* ==================================================================== */
const ReaderView: React.FC<{
  activeDoc: Document | null;
  textChunks: string[];
  currentIndex: number;
  onSentenceClick: (idx: number) => void;
  textContainerRef: React.RefObject<HTMLDivElement>;
  highlightColor: string;
  isPlaying: boolean;
  loading: boolean;
  onTogglePlay: () => void;
  onStep: (delta: number) => void;
  progress: number;
  minutesLeft: number;
  totalMinutes: number;
  voice: VoiceOption;
  speed: number;
  onSpeedChange: (s: number) => void;
  onVoiceChange: (v: string) => void;
  onSliderChange: (idx: number) => void;
  onUpload: () => void;
  onGenerateAudio: () => void;
  exporting: boolean;
  exportProgress: ExportProgress | null;
  onCancelExport: () => void;
  exportEngine: JobEngine;
  onExportEngineChange: (engine: JobEngine) => void;
  serverAvailable: boolean;
  fastTtsAvailable: boolean;
  mlxGpuAvailable: boolean;
}> = ({
  activeDoc,
  textChunks,
  currentIndex,
  onSentenceClick,
  textContainerRef,
  highlightColor,
  isPlaying,
  loading,
  onTogglePlay,
  onStep,
  progress,
  minutesLeft,
  totalMinutes,
  voice,
  speed,
  onSpeedChange,
  onVoiceChange,
  onSliderChange,
  onUpload,
  onGenerateAudio,
  exporting,
  exportProgress,
  onCancelExport,
  exportEngine,
  onExportEngineChange,
  serverAvailable,
  fastTtsAvailable,
  mlxGpuAvailable,
}) => {
  if (!activeDoc) {
    return (
      <div className="p-8 flex flex-col items-center justify-center min-h-[60vh] text-center gap-4">
        <div className="w-16 h-16 rounded-2xl bg-surface-container-low flex items-center justify-center">
          <Icon name="auto_stories" className="text-[28px] text-on-surface-variant" />
        </div>
        <h2 className="font-headline text-2xl font-bold">Nothing open yet</h2>
        <p className="text-on-surface-variant max-w-sm font-label text-sm">
          Upload a PDF to start synthesizing it into audio.
        </p>
        <button
          onClick={onUpload}
          className="mt-2 px-5 py-2.5 bg-secondary text-on-secondary rounded-full font-label text-sm font-semibold"
        >
          Upload PDF
        </button>
      </div>
    );
  }

  return (
    <>
      <div className="p-4 md:p-8 lg:p-10 grid grid-cols-12 gap-4 md:gap-6 pb-[320px] lg:pb-0">
        {/* Document column */}
        <article className="col-span-12 lg:col-span-8 bg-surface-container-lowest rounded-2xl p-5 md:p-8 lg:p-12 shadow-ambient">
          <div className="text-[10px] tracking-widest uppercase font-label text-on-surface-variant">
            Page {Math.floor(currentIndex / 12) + 1}
          </div>
          <h1 className="font-headline text-xl md:text-3xl font-bold mt-2">
            {activeDoc.name.replace(/\.pdf$/i, '')}
          </h1>

          {/* Primary CTA — surfaced above the reading text so every user
              (mobile, tablet, desktop) sees the "generate full audio file"
              path, which is the app's headline output. Duplicated in the
              desktop sidebar for wide-screen convenience. */}
          <div className="mt-6 lg:hidden">
            <ExportAudioCard
              exporting={exporting}
              exportProgress={exportProgress}
              onGenerate={onGenerateAudio}
              onCancel={onCancelExport}
              totalSentences={activeDoc.totalSentences}
              exportEngine={exportEngine}
              onExportEngineChange={onExportEngineChange}
              serverAvailable={serverAvailable}
              fastTtsAvailable={fastTtsAvailable}
              mlxGpuAvailable={mlxGpuAvailable}
            />
          </div>

          <div
            ref={textContainerRef}
            className="mt-6 md:mt-8 md:max-h-[calc(100dvh-260px)] md:overflow-y-auto md:overscroll-contain md:pr-2 leading-[1.85] md:leading-[1.9] text-[16px] md:text-[17px] text-on-surface font-body"
          >
            {textChunks.map((chunk, idx) => {
              const isActive = idx === currentIndex;
              return (
                <span
                  key={idx}
                  onClick={() => onSentenceClick(idx)}
                  className={`cursor-pointer transition-colors ${
                    isActive ? 'active-text font-medium' : 'hover:bg-surface-container-low rounded px-0.5'
                  }`}
                  style={isActive ? { backgroundColor: highlightColor } : undefined}
                >
                  {chunk}{' '}
                </span>
              );
            })}
          </div>
        </article>

        {/* Audio Curator panel — DESKTOP only */}
        <aside className="hidden lg:flex lg:flex-col col-span-12 lg:col-span-4 gap-4">
          <div className="glass-dock rounded-2xl p-5">
            <div className="flex items-center justify-between">
              <span className="font-headline font-semibold">Audio Curator</span>
              {loading && (
                <span className="text-[10px] tracking-widest uppercase font-label text-on-surface-variant">
                  Loading…
                </span>
              )}
            </div>

            <div className="mt-4">
              <div className="flex items-center justify-between text-[11px] font-label text-on-surface-variant">
                <span>{currentIndex + 1} / {activeDoc.totalSentences}</span>
                <span>{minutesLeft} min / {totalMinutes} min remaining</span>
              </div>
              <input
                type="range"
                className="scrubber w-full mt-3"
                min={0}
                max={Math.max(1, activeDoc.totalSentences - 1)}
                value={currentIndex}
                onChange={e => onSliderChange(parseInt(e.target.value, 10))}
              />
              <div className="mt-1 h-1 bg-surface-container-highest rounded-full overflow-hidden">
                <div className="h-full bg-secondary rounded-full" style={{ width: `${progress}%` }} />
              </div>
            </div>

            <div className="mt-5">
              <div className="text-[10px] tracking-widest uppercase font-label text-on-surface-variant mb-2">
                Voice Persona
              </div>
              <select
                value={voice.id}
                onChange={e => onVoiceChange(e.target.value)}
                className="w-full bg-surface-container-lowest rounded-xl px-3 py-2.5 font-label text-sm outline-none"
              >
                {VOICES.map(v => (
                  <option key={v.id} value={v.id}>{v.name} — {v.description}</option>
                ))}
              </select>
            </div>

            <div className="mt-4">
              <div className="text-[10px] tracking-widest uppercase font-label text-on-surface-variant mb-2">
                Speed
              </div>
              <div className="flex bg-surface-container-lowest rounded-full p-1">
                {SPEED_PRESETS.map(s => (
                  <button
                    key={s}
                    onClick={() => onSpeedChange(s)}
                    className={`flex-1 py-1.5 rounded-full font-label text-xs transition-colors ${
                      speed === s
                        ? 'bg-secondary text-on-secondary font-semibold'
                        : 'text-on-surface-variant hover:text-on-surface'
                    }`}
                  >
                    {s}x
                  </button>
                ))}
              </div>
            </div>

            <div className="flex items-center justify-center gap-6 mt-6">
              <button
                onClick={() => onStep(-1)}
                className="w-11 h-11 rounded-full bg-surface-container-lowest text-on-surface flex items-center justify-center shadow-ambient hover:scale-95 transition-transform"
              >
                <Icon name="skip_previous" className="text-[22px]" />
              </button>
              <button
                onClick={onTogglePlay}
                className="w-14 h-14 rounded-full bg-secondary text-on-secondary flex items-center justify-center shadow-ambient hover:scale-95 transition-transform"
              >
                <Icon name={isPlaying ? 'pause' : 'play_arrow'} className="text-[28px]" />
              </button>
              <button
                onClick={() => onStep(1)}
                className="w-11 h-11 rounded-full bg-surface-container-lowest text-on-surface flex items-center justify-center shadow-ambient hover:scale-95 transition-transform"
              >
                <Icon name="skip_next" className="text-[22px]" />
              </button>
            </div>
          </div>

          {/* Primary call-to-action: render the whole PDF to a WAV file.
              Phrased as "take it offline" so users understand why the
              download path is better than in-browser listening. */}
          <ExportAudioCard
            exporting={exporting}
            exportProgress={exportProgress}
            onGenerate={onGenerateAudio}
            onCancel={onCancelExport}
            totalSentences={activeDoc.totalSentences}
            exportEngine={exportEngine}
            onExportEngineChange={onExportEngineChange}
            serverAvailable={serverAvailable}
            fastTtsAvailable={fastTtsAvailable}
            mlxGpuAvailable={mlxGpuAvailable}
          />

          {/* Desktop reader: active + queued jobs visible alongside the
              CTA so the user can keep an eye on the queue while reading. */}
          <JobsPanel compact />

          <div className="bg-surface-container-low rounded-2xl p-5">
            <div className="flex items-center gap-2">
              <Icon name="auto_awesome" className="text-[18px] text-secondary" />
              <span className="font-label text-xs font-semibold">AI Summary Insight</span>
            </div>
            <p className="text-xs text-on-surface-variant mt-2 leading-relaxed">
              The current section explores the structure of the document. Summaries will appear here once local models are wired in.
            </p>
          </div>
        </aside>
      </div>

      {/* MOBILE: fixed Audio Curator dock with collapse/expand */}
      <MobileAudioDock
        activeDoc={activeDoc}
        currentIndex={currentIndex}
        progress={progress}
        minutesLeft={minutesLeft}
        totalMinutes={totalMinutes}
        isPlaying={isPlaying}
        loading={loading}
        onTogglePlay={onTogglePlay}
        onStep={onStep}
        onSliderChange={onSliderChange}
        voice={voice}
        onVoiceChange={onVoiceChange}
        speed={speed}
        onSpeedChange={onSpeedChange}
      />
    </>
  );
};

/* -------- Mobile Audio Curator dock (used inside ReaderView) -------- */
const MobileAudioDock: React.FC<{
  activeDoc: Document;
  currentIndex: number;
  progress: number;
  minutesLeft: number;
  totalMinutes: number;
  isPlaying: boolean;
  loading: boolean;
  onTogglePlay: () => void;
  onStep: (delta: number) => void;
  onSliderChange: (idx: number) => void;
  voice: VoiceOption;
  onVoiceChange: (v: string) => void;
  speed: number;
  onSpeedChange: (s: number) => void;
}> = ({
  activeDoc,
  currentIndex,
  progress,
  minutesLeft,
  totalMinutes,
  isPlaying,
  loading,
  onTogglePlay,
  onStep,
  onSliderChange,
  voice,
  onVoiceChange,
  speed,
  onSpeedChange,
}) => {
  const [expanded, setExpanded] = useState(false);

  return (
    <div
      className="lg:hidden fixed left-0 right-0 z-30 px-3"
      style={{ bottom: 'calc(var(--bottom-nav-h) + var(--safe-bottom) + 8px)' }}
    >
      <div className="glass-dock rounded-2xl overflow-hidden">
        {/* Collapsed header row (always visible) */}
        <div className="p-3 flex items-center gap-3">
          <button
            onClick={() => setExpanded(e => !e)}
            className="flex-1 min-w-0 text-left"
            aria-label={expanded ? 'Collapse player' : 'Expand player'}
          >
            <div className="flex items-center gap-2 text-[11px] font-label text-on-surface-variant">
              <span className="truncate">{voice.name} — {voice.description}</span>
              {loading && <span className="text-tertiary-container shrink-0">• loading</span>}
            </div>
            <div className="mt-1.5 h-1.5 bg-surface-container-highest rounded-full overflow-hidden">
              <div className="h-full bg-secondary rounded-full" style={{ width: `${progress}%` }} />
            </div>
            <div className="mt-1 flex justify-between text-[10px] font-label text-on-surface-variant">
              <span>{currentIndex + 1} / {activeDoc.totalSentences}</span>
              <span>{minutesLeft} min left</span>
            </div>
          </button>
          <div className="flex items-center gap-1 shrink-0">
            <button
              onClick={() => onStep(-1)}
              className="w-11 h-11 rounded-full hover:bg-surface-container flex items-center justify-center text-on-surface-variant"
              aria-label="Previous"
            >
              <Icon name="skip_previous" className="text-[22px]" />
            </button>
            <button
              onClick={onTogglePlay}
              className="w-12 h-12 rounded-full bg-secondary text-on-secondary flex items-center justify-center shadow-ambient active:scale-95 transition-transform"
              aria-label={isPlaying ? 'Pause' : 'Play'}
            >
              <Icon name={isPlaying ? 'pause' : 'play_arrow'} className="text-[26px]" />
            </button>
            <button
              onClick={() => onStep(1)}
              className="w-11 h-11 rounded-full hover:bg-surface-container flex items-center justify-center text-on-surface-variant"
              aria-label="Next"
            >
              <Icon name="skip_next" className="text-[22px]" />
            </button>
            <button
              onClick={() => setExpanded(e => !e)}
              className="w-11 h-11 rounded-full hover:bg-surface-container flex items-center justify-center text-on-surface-variant"
              aria-label={expanded ? 'Collapse' : 'Expand'}
            >
              <Icon name={expanded ? 'expand_more' : 'expand_less'} className="text-[22px]" />
            </button>
          </div>
        </div>

        {/* Expanded section */}
        {expanded && (
          <div className="bg-surface-container-low/60 px-4 pb-4 pt-3 space-y-4">
            <div>
              <div className="flex items-center justify-between text-[10px] tracking-widest uppercase font-label text-on-surface-variant mb-2">
                <span>Scrub</span>
                <span>{minutesLeft} / {totalMinutes} min</span>
              </div>
              <input
                type="range"
                className="scrubber w-full"
                min={0}
                max={Math.max(1, activeDoc.totalSentences - 1)}
                value={currentIndex}
                onChange={e => onSliderChange(parseInt(e.target.value, 10))}
              />
            </div>

            <div>
              <div className="text-[10px] tracking-widest uppercase font-label text-on-surface-variant mb-2">
                Voice Persona
              </div>
              <select
                value={voice.id}
                onChange={e => onVoiceChange(e.target.value)}
                className="w-full bg-surface-container-lowest rounded-xl px-3 py-2.5 font-label text-sm outline-none"
              >
                {VOICES.map(v => (
                  <option key={v.id} value={v.id}>{v.name} — {v.description}</option>
                ))}
              </select>
            </div>

            <div>
              <div className="text-[10px] tracking-widest uppercase font-label text-on-surface-variant mb-2">
                Speed
              </div>
              <div className="flex bg-surface-container-lowest rounded-full p-1">
                {SPEED_PRESETS.map(s => (
                  <button
                    key={s}
                    onClick={() => onSpeedChange(s)}
                    className={`flex-1 py-3 rounded-full font-label text-xs transition-colors ${
                      speed === s
                        ? 'bg-secondary text-on-secondary font-semibold'
                        : 'text-on-surface-variant'
                    }`}
                  >
                    {s}x
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

/* ==================================================================== */
/* Settings                                                              */
/* ==================================================================== */
const SettingsView: React.FC<{
  settings: Settings;
  onChange: (patch: Partial<Settings>) => void;
  modelStatus: ModelStatus;
  modelProgress: TtsProgressEvent | null;
  onDeleteModel: () => void;
  lanUrl?: string | null;
  storedMb: number;
  hasTerminalJobs: boolean;
  fastTtsAvailable: boolean;
  mlxGpuAvailable: boolean;
}> = ({
  settings,
  onChange,
  modelStatus,
  modelProgress,
  onDeleteModel,
  lanUrl,
  storedMb,
  hasTerminalJobs,
  fastTtsAvailable,
  mlxGpuAvailable,
}) => {
  const [confirmDelete, setConfirmDelete] = React.useState(false);
  const statusLabel: Record<ModelStatus, string> = {
    idle:         'Not downloaded',
    initializing: 'Downloading…',
    ready:        'Cached on device',
    error:        'Download failed',
  };
  const statusColor: Record<ModelStatus, string> = {
    idle:         'text-on-surface-variant',
    initializing: 'text-secondary',
    ready:        'text-tertiary',
    error:        'text-error',
  };

  return (
    <div className="p-4 md:p-8 lg:p-12 max-w-5xl space-y-8 md:space-y-10">
      <div>
        <h2 className="text-2xl md:text-4xl font-headline font-bold tracking-tight">Preferences</h2>
        <p className="text-on-surface-variant mt-2 text-sm md:text-base">Tailor your auditory experience and reading interface.</p>
      </div>

      {/* Network access / QR code */}
      {lanUrl && (
        <div className="rounded-2xl bg-surface-container-lowest p-4 shadow-ambient">
          <div className="font-label text-sm font-semibold mb-3">Open on another device</div>
          <div className="flex items-center gap-4">
            <QRCodeSVG
              value={lanUrl}
              size={120}
              bgColor="transparent"
              fgColor="currentColor"
              className="rounded-lg"
            />
            <div>
              <p className="text-xs text-on-surface-variant font-label mb-1">Scan from your phone</p>
              <p className="text-sm font-mono break-all">{lanUrl}</p>
            </div>
          </div>
        </div>
      )}

      {/* Voice preferences */}
      <section className="grid grid-cols-12 gap-6 items-start">
        <div className="col-span-12 md:col-span-4">
          <h3 className="font-headline font-semibold">Voice Preferences</h3>
          <p className="text-sm text-on-surface-variant mt-2 font-label">
            Choose the voice that best suits your listening style. High-fidelity models provide the most natural cadence.
          </p>
        </div>
        <div className="col-span-12 md:col-span-8 bg-surface-container-low rounded-2xl p-6 space-y-5">
          <div>
            <div className="text-[10px] tracking-widest uppercase font-label text-on-surface-variant mb-2">
              Voice Type
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {VOICES.map(v => {
                const selected = settings.voice === v.id;
                return (
                  <button
                    key={v.id}
                    onClick={() => onChange({ voice: v.id })}
                    className={`text-left p-4 rounded-xl transition-colors relative ${
                      selected
                        ? 'bg-surface-container-lowest shadow-ambient'
                        : 'bg-surface-container hover:bg-surface-container-high'
                    }`}
                  >
                    <div className="font-semibold font-label text-sm flex items-center gap-2">
                      {v.name} {v.tier && <span className="text-[9px] tracking-widest uppercase text-tertiary-container">{v.tier}</span>}
                    </div>
                    <div className="text-xs text-on-surface-variant mt-1">{v.description}</div>
                    {selected && (
                      <Icon name="check_circle" className="absolute top-3 right-3 text-secondary text-[18px]" />
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          <div>
            <div className="flex items-center justify-between text-[10px] tracking-widest uppercase font-label text-on-surface-variant mb-2">
              <span>Speed</span>
              <span>{settings.speed.toFixed(2)}x</span>
            </div>
            <input
              type="range"
              min={0.5}
              max={2.5}
              step={0.05}
              value={settings.speed}
              onChange={e => onChange({ speed: parseFloat(e.target.value) })}
              className="scrubber w-full"
            />
          </div>

          <div>
            <div className="text-[10px] tracking-widest uppercase font-label text-on-surface-variant mb-2">
              Auto-download format
            </div>
            <div className="flex bg-surface-container-lowest rounded-full p-1">
              {(['mp3', 'wav'] as const).map(fmt => (
                <button
                  key={fmt}
                  onClick={() => onChange({ preferredFormat: fmt })}
                  className={`flex-1 py-1.5 rounded-full font-label text-xs transition-colors ${
                    settings.preferredFormat === fmt
                      ? 'bg-secondary text-on-secondary font-semibold'
                      : 'text-on-surface-variant hover:text-on-surface'
                  }`}
                >
                  {fmt === 'wav' ? 'WAV (lossless)' : 'MP3 (10× smaller, fast)'}
                </button>
              ))}
            </div>
          </div>

          {fastTtsAvailable && (
            <div>
              <div className="text-[10px] tracking-widest uppercase font-label text-on-surface-variant mb-2">
                Full-book export engine
              </div>
              <div className="flex bg-surface-container-lowest rounded-full p-1">
                {([
                  { id: 'kokoro' as const, label: mlxGpuAvailable ? 'Kokoro (GPU + CPU)' : 'Kokoro (Neural)' },
                  { id: 'fast' as const, label: 'macOS Fast' },
                ]).map(opt => (
                  <button
                    key={opt.id}
                    onClick={() => onChange({ exportEngine: opt.id })}
                    className={`flex-1 py-1.5 rounded-full font-label text-xs transition-colors ${
                      (opt.id === 'fast' ? settings.exportEngine === 'fast' : settings.exportEngine !== 'fast')
                        ? 'bg-secondary text-on-secondary font-semibold'
                        : 'text-on-surface-variant hover:text-on-surface'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </section>

      {/* Reading style */}
      <section className="grid grid-cols-12 gap-6 items-start">
        <div className="col-span-12 md:col-span-4">
          <h3 className="font-headline font-semibold">Reading Style</h3>
          <p className="text-sm text-on-surface-variant mt-2 font-label">
            Customize the visual feedback during audio playback to maintain your focus.
          </p>
        </div>
        <div className="col-span-12 md:col-span-8 bg-surface-container-low rounded-2xl p-6 space-y-5">
          <button
            onClick={() => onChange({ autoScroll: !settings.autoScroll })}
            className="flex items-center justify-between w-full min-h-[44px] text-left"
          >
            <div>
              <div className="font-semibold font-label text-sm">Auto-scroll document</div>
              <div className="text-xs text-on-surface-variant mt-0.5">
                Keep the active sentence always in view.
              </div>
            </div>
            <div
              className={`shrink-0 w-12 h-7 rounded-full transition-colors relative ${
                settings.autoScroll ? 'bg-secondary' : 'bg-surface-container-highest'
              }`}
            >
              <div
                className={`absolute top-1 w-5 h-5 rounded-full bg-surface-container-lowest shadow transform transition-transform ${
                  settings.autoScroll ? 'translate-x-6' : 'translate-x-1'
                }`}
              />
            </div>
          </button>

          <div>
            <div className="text-[10px] tracking-widest uppercase font-label text-on-surface-variant mb-2">
              Active Highlight Color
            </div>
            <div className="flex gap-2 flex-wrap">
              {HIGHLIGHT_SWATCHES.map(sw => {
                const selected = settings.highlightColor === sw.value;
                return (
                  <button
                    key={sw.label}
                    onClick={() => onChange({ highlightColor: sw.value })}
                    className={`w-11 h-11 rounded-full flex items-center justify-center transition-transform ${
                      selected ? 'scale-110 ring-2 ring-secondary ring-offset-2 ring-offset-surface-container-low' : ''
                    }`}
                    style={{ backgroundColor: sw.value }}
                    title={sw.label}
                  >
                    {selected && <Icon name="check" className="text-[16px] text-on-surface" />}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </section>

      {/* TTS Backend */}
      <section className="grid grid-cols-12 gap-6 items-start">
        <div className="col-span-12 md:col-span-4">
          <h3 className="font-headline font-semibold">TTS Backend</h3>
          <p className="text-sm text-on-surface-variant mt-2 font-label">
            Choose where synthesis runs. Auto uses the local Node server when it's running and falls back to the browser engine. Browser mode always runs in-browser — no server needed.
          </p>
        </div>
        <div className="col-span-12 md:col-span-8 bg-surface-container-low rounded-2xl p-6 space-y-3">
          {([
            {
              value: 'auto' as const,
              label: 'Auto',
              description: 'Use local server when running, browser engine as fallback',
            },
            {
              value: 'browser' as const,
              label: 'Browser (WebGPU)',
              description: 'Always run in-browser — no server needed. First use downloads ~85 MB model.',
            },
          ] satisfies Array<{ value: TTSBackendMode; label: string; description: string }>).map(({ value, label, description }) => {
            const selected = settings.ttsBackend === value;
            return (
              <button
                key={value}
                onClick={() => onChange({ ttsBackend: value })}
                className={`w-full text-left p-4 rounded-xl transition-colors relative ${
                  selected
                    ? 'bg-surface-container-lowest shadow-ambient'
                    : 'bg-surface-container hover:bg-surface-container-high'
                }`}
              >
                <div className="flex items-center gap-3">
                  <div className={`w-4 h-4 rounded-full border-2 shrink-0 flex items-center justify-center ${
                    selected ? 'border-secondary' : 'border-on-surface-variant'
                  }`}>
                    {selected && <div className="w-2 h-2 rounded-full bg-secondary" />}
                  </div>
                  <div>
                    <div className="font-semibold font-label text-sm">{label}</div>
                    <div className="text-xs text-on-surface-variant mt-0.5">{description}</div>
                    {value === 'browser' && selected && (
                      <div className={`text-xs mt-1 font-label ${
                        typeof navigator !== 'undefined' && 'gpu' in navigator
                          ? 'text-tertiary'
                          : 'text-on-surface-variant'
                      }`}>
                        {typeof navigator !== 'undefined' && 'gpu' in navigator
                          ? 'WebGPU detected — best performance'
                          : 'WebGPU not available — will use WASM (slower)'}
                      </div>
                    )}
                  </div>
                </div>
              </button>
            );
          })}
          {settings.ttsBackend === 'browser' && modelStatus === 'initializing' && modelProgress && (
            <div className="mt-2 space-y-1">
              <div className="flex justify-between text-[11px] font-label text-on-surface-variant">
                <span>Downloading model…</span>
                <span>{Math.round(modelProgress.fraction * 100)}%</span>
              </div>
              <div className="h-1.5 bg-surface-container rounded-full overflow-hidden">
                <div
                  className="h-full bg-secondary rounded-full transition-all duration-300"
                  style={{ width: `${Math.round(modelProgress.fraction * 100)}%` }}
                />
              </div>
            </div>
          )}
        </div>
      </section>

      {/* Voice Model Storage */}
      <section className="grid grid-cols-12 gap-6 items-start">
        <div className="col-span-12 md:col-span-4">
          <h3 className="font-headline font-semibold">Voice Model</h3>
          <p className="text-sm text-on-surface-variant mt-2 font-label">
            Kokoro-82M neural voice (~85 MB) runs entirely on-device via WebAssembly/WebGPU. Weights are cached in IndexedDB — the first load is a one-time download; subsequent loads are instant and offline.
          </p>
        </div>
        <div className="col-span-12 md:col-span-8 bg-surface-container-low rounded-2xl p-6 space-y-4">
          <div className="flex items-center gap-3">
            <div className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
              modelStatus === 'ready' ? 'bg-tertiary-container/40' :
              modelStatus === 'initializing' ? 'bg-secondary-container' :
              modelStatus === 'error' ? 'bg-error-container/40' :
              'bg-surface-container'
            }`}>
              <Icon
                name={
                  modelStatus === 'ready' ? 'check_circle' :
                  modelStatus === 'initializing' ? 'downloading' :
                  modelStatus === 'error' ? 'error_outline' :
                  'cloud_download'
                }
                className={`text-[20px] ${statusColor[modelStatus]} ${modelStatus === 'initializing' ? 'animate-pulse' : ''}`}
              />
            </div>
            <div className="min-w-0">
              <div className="font-semibold font-label text-sm">
                Kokoro · {VOICES.find(v => v.id === settings.voice)?.name ?? 'Voice'}
              </div>
              <div className={`text-xs font-label mt-0.5 ${statusColor[modelStatus]}`}>
                {statusLabel[modelStatus]}
              </div>
            </div>
          </div>

          <div className="space-y-2">
            {[
              { label: 'Storage location', value: 'Origin Private File System (OPFS)' },
              { label: 'Persists after cache clear', value: 'Yes' },
              { label: 'Download size', value: '~20 MB per voice' },
              { label: 'Runs on', value: 'WebAssembly (CPU, all devices)' },
            ].map(row => (
              <div key={row.label} className="flex justify-between items-center py-1 border-b border-surface-container last:border-0">
                <span className="text-xs text-on-surface-variant font-label">{row.label}</span>
                <span className="text-xs font-label font-medium">{row.value}</span>
              </div>
            ))}
          </div>

          {modelStatus === 'ready' && (
            confirmDelete ? (
              <div className="flex items-center gap-3 p-3 rounded-xl bg-error-container/30">
                <span className="flex-1 text-xs font-label text-on-surface">
                  Delete all cached voices? They will re-download next time.
                </span>
                <button
                  onClick={() => { setConfirmDelete(false); onDeleteModel(); }}
                  className="px-3 py-1.5 rounded-full bg-error text-on-primary text-xs font-semibold font-label hover:opacity-90 active:scale-95 transition"
                >
                  Delete
                </button>
                <button
                  onClick={() => setConfirmDelete(false)}
                  className="px-3 py-1.5 rounded-full bg-surface-container text-on-surface text-xs font-semibold font-label hover:bg-surface-container-high active:scale-95 transition"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                onClick={() => setConfirmDelete(true)}
                className="flex items-center gap-2 text-sm font-label text-on-surface-variant hover:text-error transition-colors min-h-[44px]"
              >
                <Icon name="delete_outline" className="text-[18px]" />
                Remove cached voices from device
              </button>
            )
          )}
        </div>
      </section>

      {/* Audio Storage */}
      <section className="grid grid-cols-12 gap-6 items-start">
        <div className="col-span-12 md:col-span-4">
          <h3 className="font-headline font-semibold">Audio Storage</h3>
          <p className="text-sm text-on-surface-variant mt-2 font-label">
            Synthesized audio is stored in IndexedDB on this device. Clearing finished jobs frees the space immediately.
          </p>
        </div>
        <div className="col-span-12 md:col-span-8 bg-surface-container-low rounded-2xl p-6 space-y-4">
          <div className="text-sm text-on-surface-variant font-label">
            Audio stored on this device:{' '}
            <span className="font-semibold text-on-surface">{storedMb.toFixed(1)} MB</span>
          </div>
          {hasTerminalJobs && (
            <button
              onClick={() => clearTerminalJobs().catch(console.error)}
              className="bg-error-container text-on-error-container rounded-full px-4 py-2 text-sm font-label hover:opacity-80 transition-opacity"
            >
              Clear done jobs
            </button>
          )}
        </div>
      </section>

      {/* AI Summary */}
      {/* About / local */}
      <section className="grid grid-cols-12 gap-6 items-start">
        <div className="col-span-12 md:col-span-4">
          <h3 className="font-headline font-semibold">About</h3>
          <p className="text-sm text-on-surface-variant mt-2 font-label">
            This instance runs entirely on your system. No document leaves your device.
          </p>
        </div>
        <div className="col-span-12 md:col-span-8 bg-surface-container-low rounded-2xl p-6">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-secondary-container flex items-center justify-center">
              <Icon name="hub" className="text-secondary" />
            </div>
            <div>
              <div className="font-semibold">Local Runtime</div>
              <div className="text-xs text-on-surface-variant font-label">
                PDF parsing and AI narration run entirely in your browser — no server, no cloud.
              </div>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
};

/* ==================================================================== */
/* Mini Player                                                           */
/* ==================================================================== */
const MiniPlayer: React.FC<{
  doc: Document;
  currentIndex: number;
  progress: number;
  minutesLeft: number;
  isPlaying: boolean;
  onTogglePlay: () => void;
  onStep: (delta: number) => void;
  onOpenReader: () => void;
}> = ({ doc, currentIndex, progress, minutesLeft, isPlaying, onTogglePlay, onStep, onOpenReader }) => {
  return (
    <div
      className="fixed left-1/2 -translate-x-1/2 w-[min(680px,calc(100%-1.5rem))] glass-dock rounded-2xl p-3 flex items-center gap-3 z-50"
      style={{ bottom: 'calc(var(--bottom-nav-h) + var(--safe-bottom) + 1.5rem)' }}
    >
      <button
        onClick={onOpenReader}
        className="w-11 h-12 rounded-lg overflow-hidden bg-surface-container-high flex items-center justify-center shrink-0"
      >
        {doc.thumbnail ? (
          <img src={doc.thumbnail} alt="" className="w-full h-full object-cover" />
        ) : (
          <Icon name="picture_as_pdf" className="text-on-surface-variant" />
        )}
      </button>
      <div className="flex-1 min-w-0">
        <button onClick={onOpenReader} className="block text-left w-full">
          <div className="text-sm font-medium truncate">{doc.name}</div>
          <div className="text-[11px] text-on-surface-variant font-label">
            Sentence {currentIndex + 1} / {doc.totalSentences} • {minutesLeft} min left
          </div>
        </button>
        <div className="mt-1 h-1 bg-surface-container-highest rounded-full overflow-hidden">
          <div className="h-full bg-secondary rounded-full" style={{ width: `${progress}%` }} />
        </div>
      </div>
      <div className="flex items-center gap-1">
        <button
          onClick={() => onStep(-1)}
          aria-label="Previous sentence"
          className="w-11 h-11 rounded-full hover:bg-surface-container flex items-center justify-center text-on-surface-variant"
        >
          <Icon name="skip_previous" className="text-[22px]" />
        </button>
        <button
          onClick={onTogglePlay}
          aria-label={isPlaying ? 'Pause' : 'Play'}
          className="w-11 h-11 rounded-full bg-secondary text-on-secondary flex items-center justify-center hover:scale-95 transition-transform"
        >
          <Icon name={isPlaying ? 'pause' : 'play_arrow'} className="text-[24px]" />
        </button>
        <button
          onClick={() => onStep(1)}
          aria-label="Next sentence"
          className="w-11 h-11 rounded-full hover:bg-surface-container flex items-center justify-center text-on-surface-variant"
        >
          <Icon name="skip_next" className="text-[22px]" />
        </button>
      </div>
    </div>
  );
};

/* ==================================================================== */
/* Summary Panel — local, offline, no API key needed                    */
/* ==================================================================== */
type SummaryState =
  | { kind: 'loading' }
  | { kind: 'done'; sentences: string[]; totalSentences: number; totalWords: number; generatedAt: number }
  | { kind: 'error'; message: string };

const AISummaryPanel: React.FC<{
  doc: Document;
  onClose: () => void;
}> = ({ doc, onClose }) => {
  const [state, setState] = React.useState<SummaryState>({ kind: 'loading' });

  const generate = React.useCallback(async (isRegenerate: boolean) => {
    if (isRegenerate) await deleteSummary(doc.id).catch(() => {});
    setState({ kind: 'loading' });

    // Yield to the browser paint so the spinner shows before we crunch
    await new Promise(r => setTimeout(r, 30));

    try {
      const topN = pickTopN(doc.textChunks.length);
      const { selected, totalSentences, totalWords } =
        extractiveSummarize(doc.textChunks, topN);

      const summary = selected.join('\n');
      const generatedAt = Date.now();
      putSummary({ docId: doc.id, summary, generatedAt, totalSentences, totalWords }).catch(console.error);
      setState({ kind: 'done', sentences: selected, totalSentences, totalWords, generatedAt });
    } catch (err) {
      setState({ kind: 'error', message: err instanceof Error ? err.message : String(err) });
    }
  }, [doc]);

  // On mount: try cache first, otherwise generate
  React.useEffect(() => {
    let active = true;
    getSummary(doc.id).then(cached => {
      if (!active) return;
      if (cached) {
        setState({
          kind: 'done',
          sentences: cached.summary.split('\n'),
          totalSentences: cached.totalSentences,
          totalWords: cached.totalWords,
          generatedAt: cached.generatedAt,
        });
      } else {
        generate(false);
      }
    }).catch(() => generate(false));
    return () => { active = false; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const formatDate = (ts: number) =>
    new Date(ts).toLocaleDateString(undefined, {
      month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
    });

  return (
    <>
      {/* Backdrop */}
      <div
        className="fixed inset-0 bg-black/30 z-40 backdrop-blur-[2px]"
        onClick={onClose}
        aria-hidden="true"
      />

      {/* Slide-in panel */}
      <aside
        className="fixed right-0 top-0 h-full w-full max-w-[480px] bg-surface z-50 flex flex-col shadow-2xl"
        role="dialog"
        aria-label="Summary"
        style={{ animation: 'slideInRight 220ms ease-out' }}
      >
        {/* Header */}
        <div className="flex items-center gap-3 px-5 py-4 border-b border-surface-container safe-top">
          <div className="w-8 h-8 rounded-xl bg-secondary-container flex items-center justify-center shrink-0">
            <Icon name="auto_awesome" className="text-[18px] text-secondary" />
          </div>
          <div className="flex-1 min-w-0">
            <div className="font-headline font-semibold text-sm">Key Passages</div>
            <div className="text-[11px] text-on-surface-variant font-label truncate">
              {doc.name.replace(/\.pdf$/i, '')}
            </div>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            {state.kind === 'done' && (
              <button
                onClick={() => generate(true)}
                title="Regenerate"
                className="w-8 h-8 rounded-full flex items-center justify-center text-on-surface-variant hover:bg-surface-container transition-colors"
              >
                <Icon name="refresh" className="text-[18px]" />
              </button>
            )}
            <button
              onClick={onClose}
              aria-label="Close"
              className="w-8 h-8 rounded-full flex items-center justify-center text-on-surface-variant hover:bg-surface-container transition-colors"
            >
              <Icon name="close" className="text-[20px]" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5">
          {state.kind === 'loading' && (
            <div className="flex items-center gap-3 py-12 justify-center text-on-surface-variant">
              <span
                className="material-symbols-outlined text-[20px]"
                style={{ animation: 'spin 1.4s linear infinite' }}
              >
                progress_activity
              </span>
              <span className="text-sm font-label">Extracting key passages…</span>
            </div>
          )}

          {state.kind === 'error' && (
            <div className="flex flex-col items-center justify-center text-center gap-4 py-12">
              <Icon name="error_outline" className="text-[32px] text-error" />
              <p className="text-sm text-on-surface-variant font-label max-w-xs">{state.message}</p>
              <button
                onClick={() => generate(false)}
                className="px-5 py-2.5 bg-secondary text-on-secondary rounded-full font-label text-sm font-semibold"
              >
                Retry
              </button>
            </div>
          )}

          {state.kind === 'done' && (
            <div className="space-y-4">
              {/* Meta row */}
              <div className="flex items-center gap-2 text-[11px] font-label text-on-surface-variant">
                <Icon name="check_circle" className="text-[14px] text-secondary" />
                <span>
                  {state.totalSentences <= 15
                    ? `Short document — showing all ${state.totalSentences} sentences`
                    : state.sentences.length === 1
                      ? `Extracted from ${state.totalSentences} sentences · ${state.totalWords.toLocaleString()} words`
                      : `${state.sentences.length} of ${state.totalSentences} sentences · ${state.totalWords.toLocaleString()} words total`}
                </span>
                <span className="ml-auto">{formatDate(state.generatedAt)}</span>
              </div>

              {/* Offline badge */}
              <div className="flex items-center gap-1.5 text-[10px] font-label text-on-surface-variant/60">
                <Icon name="lock" className="text-[12px]" />
                <span>Extracted locally · no data leaves your device</span>
              </div>

              {/* Sentences */}
              <div className="space-y-3">
                {state.sentences.map((sentence, i) => (
                  <div
                    key={i}
                    className="flex gap-3 items-start bg-surface-container-low rounded-xl p-3"
                  >
                    <span className="text-[10px] font-label text-on-surface-variant/50 mt-0.5 shrink-0 w-4 text-right">
                      {i + 1}
                    </span>
                    <p className="text-sm text-on-surface font-body leading-relaxed">
                      {sentence}
                    </p>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </aside>

      <style>{`
        @keyframes slideInRight {
          from { transform: translateX(100%); }
          to   { transform: translateX(0); }
        }
        @keyframes spin {
          from { transform: rotate(0deg); }
          to   { transform: rotate(360deg); }
        }
      `}</style>
    </>
  );
};
