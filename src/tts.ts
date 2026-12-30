/**
 * TTSEngine — Kokoro-82M with two execution backends.
 *
 * Backend 1 (preferred, default dev path): local Node server at
 *   http://localhost:3001. Runs fp32 kokoro-js via onnxruntime-node —
 *   reference quality, fast on any laptop, no browser RAM ceiling.
 *   See `server/index.js`. On module init we probe /api/health; if it
 *   answers `ready: true`, every generate()/stream() call routes there.
 *
 * Backend 2 (fallback, Vercel demo): in-browser kokoro-js +
 *   onnxruntime-web with q8 weights. ~85 MB download, lower quality
 *   but keeps the hosted demo self-contained with zero backend.
 *
 * Why Kokoro over Piper: Kokoro-82M is a 325M-parameter StyleTTS-family
 * model with voice quality comparable to commercial cloud TTS and
 * dramatically better than Piper's "low" models.
 *
 * Primary use case in this app: full-document synthesis to a
 * downloadable audio file. That sidesteps every mobile-browser
 * audio-pipeline issue (codec resampling, AVFoundation warble, tab-mode
 * interrupts) by letting the user play the output in their OS-native
 * audio app.
 */
import type { KokoroTTS } from 'kokoro-js';
import { splitLongPassage } from './narration';
import { withKokoroLimits } from '../shared/kokoroLimits.js';
import { encodeWav as encodeWavBlob, encodeWavFromInt16 } from './audio';
import { apiUrl, isJsonResponse } from './api';

/* -------- fetch() interceptor for kokoro-js voice files --------
 * kokoro-js bakes in a hardcoded huggingface.co URL for its voice .bin
 * style embeddings (see node_modules/kokoro-js/dist/kokoro.js — the loader
 * does NOT honor transformers.js's env.remoteHost). Left alone, that's a
 * third-party request on first play, which contradicts the "runs locally"
 * promise the UI makes.
 *
 * Keep this pure (zero external imports) so module init does not pull
 * kokoro-js or @huggingface/transformers into the initial JS bundle.
 *
 * kokoro-js also stores fetched voices in a CacheStorage bucket keyed by
 * the request URL (caches.open("kokoro-voices")) — after the first rewrite
 * the file gets cached under our own origin URL, so subsequent loads don't
 * hit the network at all.
 */
export function installHfVoiceFetchInterceptor(): void {
  if (typeof window === 'undefined' || typeof window.fetch !== 'function') return;
  const currentFetch = window.fetch as typeof fetch & { __aaHfVoicePatched?: boolean };
  if (currentFetch.__aaHfVoicePatched) return;

  const HF_VOICE_RE =
    /^https?:\/\/huggingface\.co\/onnx-community\/Kokoro-82M-v1\.0-ONNX\/resolve\/main\/voices\/([A-Za-z0-9_-]+\.bin)$/;
  const originalFetch = currentFetch.bind(window);
  const patchedFetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    try {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : (input as Request).url;
      const m = HF_VOICE_RE.exec(url);
      if (m) {
        const local = `/models/onnx-community/Kokoro-82M-v1.0-ONNX/voices/${m[1]}`;
        return originalFetch(local, init);
      }
    } catch {
      /* fall through to original fetch */
    }
    return originalFetch(input, init);
  }) as typeof fetch & { __aaHfVoicePatched?: boolean };
  patchedFetch.__aaHfVoicePatched = true;
  window.fetch = patchedFetch;
}

/**
 * Dynamically import kokoro-js and @huggingface/transformers ONLY when
 * entering the browser-fallback path, keeping the initial entry bundle small
 * when the local Node server is available.
 *
 * Self-hosted model delivery:
 *   1. Privacy: no third-party request on first play.
 *   2. Reliability: immune to HF CDN outages or rate limits.
 *   3. Versioning: weights are pinned to what ships under public/models/.
 */
async function loadBrowserKokoroDeps(): Promise<{ KokoroTTS: typeof KokoroTTS }> {
  installHfVoiceFetchInterceptor();
  const [{ KokoroTTS: KokoroTTSClass, env: kokoroEnv }, { env: transformersEnv }] =
    await Promise.all([import('kokoro-js'), import('@huggingface/transformers')]);

  // ORT wasm — local copy in public/ort/. cdnjs historically 404s on the
  // .mjs loader modules that recent onnxruntime-web requires.
  kokoroEnv.wasmPaths = '/ort/';

  // Resolve transformers.js's fetches to our own origin. With remoteHost =
  // '/models/' and remotePathTemplate = '{model}/', a request for model id
  // `onnx-community/Kokoro-82M-v1.0-ONNX` with file `onnx/model_quantized.onnx`
  // becomes `/models/onnx-community/Kokoro-82M-v1.0-ONNX/onnx/model_quantized.onnx`.
  transformersEnv.remoteHost = '/models/';
  transformersEnv.remotePathTemplate = '{model}/';
  // Still use the browser (IndexedDB) cache to avoid repeat downloads.
  transformersEnv.useBrowserCache = true;
  // `allowLocalModels` is a Node-only concept (filesystem paths); keep off.
  transformersEnv.allowLocalModels = false;

  return { KokoroTTS: KokoroTTSClass };
}

export type ModelStatus = 'idle' | 'initializing' | 'ready' | 'error';
export type VoiceId = string;

export interface ProgressEvent {
  loaded: number;
  total: number;
  file: string;
  /** 0–1 overall fraction */
  fraction: number;
}

export interface KokoroVoice {
  id: VoiceId;
  name: string;
  description: string;
  tier?: 'Premium';
}

/**
 * All 28 Kokoro-v1.0 voices. Ordered by region/gender, then roughly by
 * the public Kokoro quality rubric within each group (A-grade voices
 * surface before lower grades). `tier: 'Premium'` marks voices graded
 * A-/B+ or above on the reference scorecard — the rest are still fully
 * supported, just less polished on long reads. All `.bin` embeddings
 * ship with the repo under public/models/.../voices/ (~510 KB × 28 =
 * 14 MB) so every voice works offline.
 */
export const KOKORO_VOICES: KokoroVoice[] = [
  // --- American female ---------------------------------------------
  { id: 'af_heart',    name: 'Heart',    description: 'US · Warm female (flagship)', tier: 'Premium' },
  { id: 'af_bella',    name: 'Bella',    description: 'US · Expressive female',      tier: 'Premium' },
  { id: 'af_nicole',   name: 'Nicole',   description: 'US · Soft, intimate female' },
  { id: 'af_aoede',    name: 'Aoede',    description: 'US · Melodic female' },
  { id: 'af_kore',     name: 'Kore',     description: 'US · Measured female' },
  { id: 'af_sarah',    name: 'Sarah',    description: 'US · Clear neutral female' },
  { id: 'af_nova',     name: 'Nova',     description: 'US · Bright female' },
  { id: 'af_sky',      name: 'Sky',      description: 'US · Calm female' },
  { id: 'af_alloy',    name: 'Alloy',    description: 'US · Crisp female' },
  { id: 'af_jessica',  name: 'Jessica',  description: 'US · Conversational female' },
  { id: 'af_river',    name: 'River',    description: 'US · Steady female' },
  // --- American male -----------------------------------------------
  { id: 'am_michael',  name: 'Michael',  description: 'US · Natural male',           tier: 'Premium' },
  { id: 'am_puck',     name: 'Puck',     description: 'US · Playful male' },
  { id: 'am_fenrir',   name: 'Fenrir',   description: 'US · Deep male' },
  { id: 'am_onyx',     name: 'Onyx',     description: 'US · Smooth male' },
  { id: 'am_echo',     name: 'Echo',     description: 'US · Resonant male' },
  { id: 'am_eric',     name: 'Eric',     description: 'US · Everyday male' },
  { id: 'am_liam',     name: 'Liam',     description: 'US · Youthful male' },
  { id: 'am_adam',     name: 'Adam',     description: 'US · Plain male' },
  { id: 'am_santa',    name: 'Santa',    description: 'US · Jolly older male' },
  // --- British female ----------------------------------------------
  { id: 'bf_emma',     name: 'Emma',     description: 'UK · Refined female',         tier: 'Premium' },
  { id: 'bf_isabella', name: 'Isabella', description: 'UK · Warm female' },
  { id: 'bf_alice',    name: 'Alice',    description: 'UK · Polite female' },
  { id: 'bf_lily',     name: 'Lily',     description: 'UK · Light female' },
  // --- British male ------------------------------------------------
  { id: 'bm_fable',    name: 'Fable',    description: 'UK · Narrator male',          tier: 'Premium' },
  { id: 'bm_george',   name: 'George',   description: 'UK · Authoritative male' },
  { id: 'bm_lewis',    name: 'Lewis',    description: 'UK · Mellow male' },
  { id: 'bm_daniel',   name: 'Daniel',   description: 'UK · Direct male' },
];

export const DEFAULT_VOICE_ID: VoiceId = 'af_heart';

/** Piper-era alias so existing imports keep working during migration. */
export const PIPER_VOICES = KOKORO_VOICES;

/** Kokoro outputs audio at 24 kHz mono Float32. Exposed for WAV export. */
export const KOKORO_SAMPLE_RATE = 24000;

const MODEL_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX';
/**
 * Quantization choice for the browser fallback only (the server also
 * runs q8 from the on-disk LFS weights):
 *   fp32: 325 MB — reference quality, impractical on web
 *   q8:    85 MB — near-fp32 quality, our browser default
 *   q4:    46 MB — smaller, mild prosody loss
 *   q4f16: 52 MB — compromise
 */
const DEFAULT_DTYPE = 'q8' as const;

/* -------- Local server backend ------------------------------------- */
/**
 * Endpoint for the Node-side Kokoro server. Defaults to same-origin ('')
 * so Vite's `/api` proxy (dev) and Express static serving (prod/LAN/phone)
 * work seamlessly without hardcoding `localhost`. On static deploys with
 * no backend (e.g. Vercel), `/api/health` fails fast or returns SPA HTML
 * (rejected by `isJsonResponse`), falling back to in-browser kokoro-js.
 *
 * Overridable with VITE_KOKORO_SERVER for split-origin setups.
 */
interface ServerHealth {
  ready: boolean;
  voices: string[];
  sampleRate: number;
  dtype: string;
  fastTts?: boolean;
  mlxGpu?: boolean;
  ffmpeg?: boolean;
  lanIp?: string | null;
}

/**
 * One-shot probe of /api/health. Resolves with the parsed body on a
 * ready server, or null on any failure (unreachable, non-200, HTML SPA
 * fallback, not ready, timeout). Intentionally silent — the fallback
 * path is expected on static deploys.
 */
async function probeLocalServer(timeoutMs = 1500): Promise<ServerHealth | null> {
  if (typeof fetch === 'undefined') return null;
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs);
    const res = await fetch(apiUrl('/api/health'), { signal: ctl.signal });
    clearTimeout(t);
    if (!isJsonResponse(res)) return null;
    const body = (await res.json()) as ServerHealth;
    return body && typeof body === 'object' && body.ready ? body : null;
  } catch {
    return null;
  }
}

/**
 * Resolved lazily on first TTSEngine use so startup isn't blocked. Positive
 * probes are cached; negative probes clear the slot so a later retry can
 * discover the server once workers finish warming up.
 */
let serverHealthPromise: Promise<ServerHealth | null> | null = null;
function getServerHealth(): Promise<ServerHealth | null> {
  if (!serverHealthPromise) {
    serverHealthPromise = probeLocalServer().then((health) => {
      if (!health) serverHealthPromise = null;
      return health;
    });
  }
  return serverHealthPromise;
}

/**
 * Parse the /api/stream framed wire format in O(N) total time using a chunk
 * queue instead of reallocating and copying the entire buffer on every TCP
 * chunk. Layout: [u32 sampleRate][(u32 slen)(utf8)(u32 pcmlen)(f32le pcm)]…
 */
async function* parseStreamFrames(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): AsyncGenerator<{ pcm: Float32Array; sampleRate: number; sentence: string }> {
  const queue: Uint8Array[] = [];
  let headIdx = 0;
  let headOffset = 0;
  let bufferedBytes = 0;

  const ensure = async (n: number): Promise<boolean> => {
    while (bufferedBytes < n) {
      const { value, done } = await reader.read();
      if (done) return false;
      if (value && value.byteLength > 0) {
        queue.push(value);
        bufferedBytes += value.byteLength;
      }
    }
    return true;
  };

  const take = (n: number): Uint8Array => {
    const out = new Uint8Array(n);
    let written = 0;
    while (written < n) {
      const head = queue[headIdx];
      const avail = head.byteLength - headOffset;
      const copyLen = Math.min(avail, n - written);
      out.set(head.subarray(headOffset, headOffset + copyLen), written);
      written += copyLen;
      headOffset += copyLen;
      if (headOffset >= head.byteLength) {
        headIdx += 1;
        headOffset = 0;
        if (headIdx >= 32 && headIdx * 2 >= queue.length) {
          queue.splice(0, headIdx);
          headIdx = 0;
        }
      }
    }
    bufferedBytes -= n;
    if (bufferedBytes === 0) {
      queue.length = 0;
      headIdx = 0;
      headOffset = 0;
    }
    return out;
  };

  const readU32 = async (): Promise<number | null> => {
    if (!(await ensure(4))) return null;
    const b = take(4);
    return (((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0);
  };

  const sr = await readU32();
  if (sr === null) return;
  const sampleRate = sr;

  const decoder = new TextDecoder('utf-8');
  while (true) {
    const slen = await readU32();
    if (slen === null) return;
    if (!(await ensure(slen))) return;
    const sentence = decoder.decode(take(slen));
    const plen = await readU32();
    if (plen === null) return;
    if (!(await ensure(plen))) return;
    const pcmBytes = take(plen);
    // `take()` allocates a fresh Uint8Array backed by its own 0-offset
    // ArrayBuffer, so it is always 4-byte-aligned for Float32Array.
    yield {
      pcm: new Float32Array(pcmBytes.buffer, pcmBytes.byteOffset, pcmBytes.byteLength / 4),
      sampleRate,
      sentence,
    };
  }
}

/** Prefer WebGPU when available (desktop Chrome/Edge/Arc) — ~5–10× faster. */
function detectDevice(): 'webgpu' | 'wasm' {
  if (typeof navigator !== 'undefined' && 'gpu' in navigator) return 'webgpu';
  return 'wasm';
}

export const MIN_SPEED = 0.5;
export const MAX_SPEED = 2.5;

/** Clamp speech rate to the supported Kokoro speed range [0.5, 2.5]. */
export function clampSpeed(speed?: number): number {
  if (typeof speed !== 'number' || !Number.isFinite(speed)) return 1;
  return Math.min(MAX_SPEED, Math.max(MIN_SPEED, speed));
}

/** Returns a known Kokoro voice id — falls back to default if unrecognised. */
export function normalizeVoiceId(voiceId: string | undefined | null): VoiceId {
  if (!voiceId) return DEFAULT_VOICE_ID;
  return KOKORO_VOICES.some((v) => v.id === voiceId) ? voiceId : DEFAULT_VOICE_ID;
}

/**
 * Nuke transformers.js's IndexedDB cache so the next load re-downloads
 * the weights. Used by the Settings "Delete model" action.
 */
export async function deleteModelFromStorage(): Promise<void> {
  try {
    await new Promise<void>((resolve) => {
      const req = indexedDB.deleteDatabase('transformers-cache');
      req.onsuccess = () => resolve();
      req.onerror   = () => resolve();
      req.onblocked = () => resolve();
    });
  } catch { /* ignore */ }
}

export type TTSBackendMode = 'auto' | 'browser';

export class TTSEngine {
  private static _instance: TTSEngine | null = null;

  private tts: KokoroTTS | null = null;
  private status: ModelStatus = 'idle';
  private currentVoiceId: VoiceId = DEFAULT_VOICE_ID;
  private onProgressCb: ((e: ProgressEvent) => void) | null = null;
  private onStatusCb: ((s: ModelStatus) => void) | null = null;
  private loadPromise: Promise<void> | null = null;
  /**
   * Set at loadModel time. When truthy, generate()/stream() route through
   * the local Node server instead of loading the in-browser ONNX engine.
   */
  private serverHealth: ServerHealth | null = null;
  /**
   * Backend selection mode. 'auto' (default) probes the local server and
   * falls back to the browser engine. 'browser' always uses the in-browser
   * kokoro-js engine, skipping the server probe entirely.
   */
  private mode: TTSBackendMode = 'auto';

  static getInstance(): TTSEngine {
    if (!TTSEngine._instance) TTSEngine._instance = new TTSEngine();
    return TTSEngine._instance;
  }

  getStatus(): ModelStatus { return this.status; }
  getCurrentVoiceId(): VoiceId { return this.currentVoiceId; }
  getMode(): TTSBackendMode { return this.mode; }

  /**
   * Change the backend mode. Call reset() after this to re-initialize
   * with the new mode on the next loadModel() call.
   */
  setMode(mode: TTSBackendMode): void {
    this.mode = mode;
  }

  /**
   * True when a local Kokoro server answered the health probe. The UI
   * uses this to decide between the server-side background job queue
   * (persistent, resumable) and the in-browser blocking synthesis path
   * (Vercel-style deploys with no backend).
   */
  isServerBacked(): boolean { return this.serverHealth != null; }

  /**
   * Load Kokoro weights (one-time ~85 MB download). Safe to call
   * repeatedly — no-op if already loaded.
   *
   * Unlike Piper, switching voice does NOT require reloading the model
   * (weights are shared; voice is a style embedding passed per call).
   * We still track `currentVoiceId` for UI convenience.
   */
  async loadModel(
    voiceId: VoiceId = DEFAULT_VOICE_ID,
    onProgress?: (e: ProgressEvent) => void,
    onStatus?: (s: ModelStatus) => void,
  ): Promise<void> {
    if (onProgress) this.onProgressCb = onProgress;
    if (onStatus)   this.onStatusCb   = onStatus;

    this.currentVoiceId = normalizeVoiceId(voiceId);

    if (this.status === 'ready' && this.tts) {
      this._setStatus('ready');
      return;
    }

    if (this.loadPromise) return this.loadPromise;

    this.loadPromise = (async () => {
      try {
        // When mode is 'auto', probe the local Node server FIRST, before
        // flipping to the 'initializing' UI state. If it answers healthy,
        // the model is already in RAM on the server side — there is nothing
        // to load in the browser, and surfacing a progress bar would be a
        // lie.
        // When mode is 'browser', skip the probe entirely and always use
        // the in-browser kokoro-js engine.
        if (this.mode === 'auto') {
          const health = await getServerHealth();
          if (health) {
            this.serverHealth = health;
            this.tts = null;
            this._setStatus('ready');
            return;
          }
        }

        // Server unreachable → fall back to in-browser kokoro-js. Only
        // now do we enter the 'initializing' state, because this path
        // does involve pulling weights into the browser.
        this._setStatus('initializing');

        const { KokoroTTS: KokoroTTSClass } = await loadBrowserKokoroDeps();
        const device = detectDevice();
        const options = {
          dtype: DEFAULT_DTYPE,
          progress_callback: (p: {
            status?: string;
            loaded?: number;
            total?: number;
            file?: string;
            name?: string;
          }) => {
            // transformers.js progress callback shape varies by event.
            // We only care about file-download progress here.
            if (p?.status === 'progress' && typeof p.loaded === 'number') {
              const total = typeof p.total === 'number' && p.total > 0 ? p.total : p.loaded;
              const fraction = total > 0 ? Math.min(1, p.loaded / total) : 0;
              this.onProgressCb?.({
                loaded: p.loaded,
                total,
                file: p.file ?? p.name ?? 'model',
                fraction,
              });
            }
          },
        };
        // Some browsers expose navigator.gpu but have no compatible adapter.
        const tts = await KokoroTTSClass.from_pretrained(MODEL_ID, { ...options, device })
          .catch(error => {
            if (device !== 'webgpu') throw error;
            return KokoroTTSClass.from_pretrained(MODEL_ID, { ...options, device: 'wasm' });
          });
        this.tts = withKokoroLimits(tts);
        this._setStatus('ready');
      } catch (err) {
        console.error('[TTSEngine] loadModel failed:', err);
        this.tts = null;
        this._setStatus('error');
        throw err instanceof Error ? err : new Error(String(err));
      } finally {
        this.loadPromise = null;
      }
    })();

    return this.loadPromise;
  }

  /**
   * Backward-compatible alias from the Piper era. Kokoro's weights are
   * shared across voices so this is effectively loadModel() + remember
   * which voice to use. Kept to minimize churn in App.tsx.
   */
  async loadVoice(
    voiceId: VoiceId,
    onProgress?: (e: ProgressEvent) => void,
    onStatus?: (s: ModelStatus) => void,
  ): Promise<void> {
    return this.loadModel(voiceId, onProgress, onStatus);
  }

  /**
   * Synthesize a short text (sentence / paragraph) into a WAV Blob.
   * Suited for in-app preview playback. For whole documents prefer
   * `stream()` — it emits chunks so we can show progress and avoid
   * holding a multi-minute Float32Array in RAM all at once.
   */
  async generate(text: string, voiceId?: VoiceId, speed?: number, signal?: AbortSignal): Promise<Blob> {
    if (this.status !== 'ready') {
      throw new Error('TTS engine is not ready. Call loadModel() first.');
    }
    const voice = (voiceId ?? this.currentVoiceId) as string;
    const resolvedSpeed = clampSpeed(speed);

    if (this.serverHealth) {
      // Request Int16 LE PCM to cut Wi-Fi payload in half and skip per-sample
      // JS conversion; gracefully fall back to Float32 for older servers/mocks.
      const res = await fetch(apiUrl('/api/generate'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal,
        body: JSON.stringify({ text, voice, speed: resolvedSpeed, format: 'int16' }),
      });
      if (!res.ok) throw new Error(`Server /api/generate failed: ${res.status}`);
      const sampleRate = parseInt(res.headers.get('X-Sample-Rate') || '24000', 10);
      const buf = await res.arrayBuffer();
      if (res.headers.get('X-PCM-Format') === 'int16') {
        return encodeWavFromInt16(new Uint8Array(buf), sampleRate);
      }
      const pcm = new Float32Array(buf);
      return encodeWavBlob(pcm, sampleRate);
    }

    if (!this.tts) {
      throw new Error('TTS engine is not ready. Call loadModel() first.');
    }
    type KokoroVoiceKey = Parameters<KokoroTTS['generate']>[1] extends { voice?: infer V } | undefined ? V : string;
    const raw = await this.tts.generate(text, {
      voice: voice as KokoroVoiceKey,
      speed: resolvedSpeed,
    });
    return raw.toBlob();
  }

  /**
   * Stream PCM audio one sentence at a time. Kokoro's built-in splitter
   * handles sentence boundaries; the caller receives the raw Float32
   * samples so it can concatenate (for WAV export) or decode+schedule
   * (for gapless playback).
   *
   * The `onCancel` callback is checked between chunks so a user-pressed
   * "Cancel" can stop a long render without finishing the current chunk.
   */
  async *stream(
    text: string,
    voiceId?: VoiceId,
    onCancel?: () => boolean,
    speed?: number,
  ): AsyncGenerator<{ pcm: Float32Array; sampleRate: number; sentence: string }> {
    if (this.status !== 'ready') {
      throw new Error('TTS engine is not ready. Call loadModel() first.');
    }
    const voice = (voiceId ?? this.currentVoiceId) as string;
    const resolvedSpeed = clampSpeed(speed);

    if (this.serverHealth) {
      const ctl = new AbortController();
      const res = await fetch(apiUrl('/api/stream'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, voice, speed: resolvedSpeed }),
        signal: ctl.signal,
      });
      if (!res.ok || !res.body) {
        throw new Error(`Server /api/stream failed: ${res.status}`);
      }
      const reader = res.body.getReader();
      try {
        for await (const frame of parseStreamFrames(reader)) {
          if (onCancel?.()) {
            try { ctl.abort(); } catch { /* ignore */ }
            break;
          }
          yield frame;
        }
      } finally {
        try { reader.releaseLock(); } catch { /* ignore */ }
      }
      return;
    }

    if (!this.tts) {
      throw new Error('TTS engine is not ready. Call loadModel() first.');
    }
    type KokoroStreamVoiceKey = Parameters<KokoroTTS['stream']>[1] extends { voice?: infer V } | undefined ? V : string;
    // A plain string leaves kokoro-js 1.2.1 waiting for more input forever.
    // Flush long passages explicitly, then close to emit the final sentence.
    const { TextSplitterStream } = await import('kokoro-js');
    const input = new TextSplitterStream();
    for (const piece of splitLongPassage(text)) {
      input.push(piece);
      input.flush();
    }
    input.close();
    for await (const { text: sentence, audio } of this.tts.stream(input, {
      voice: voice as KokoroStreamVoiceKey,
      speed: resolvedSpeed,
    })) {
      if (onCancel?.()) break;
      yield { pcm: audio.audio, sampleRate: audio.sampling_rate, sentence };
    }
  }

  /** Wipe all Kokoro state and reset the singleton. The mode is preserved. */
  reset(): void {
    this.tts = null;
    this.status = 'idle';
    this.loadPromise = null;
    this.onStatusCb = null;
    this.onProgressCb = null;
    serverHealthPromise = null;
    this.serverHealth = null;
    TTSEngine._instance = null;
  }

  /* ------- private ------- */
  private _setStatus(s: ModelStatus) {
    this.status = s;
    this.onStatusCb?.(s);
  }
}
