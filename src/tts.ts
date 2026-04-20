/**
 * TTSEngine — thin wrapper around kokoro-js (Kokoro-82M v1.0).
 *
 * Why Kokoro over Piper: Kokoro-82M is a 325M-parameter StyleTTS-family
 * model quantized to ~85 MB (q8). Voice quality is comparable to
 * commercial cloud TTS (ElevenLabs, Google, Azure) and dramatically
 * better than Piper's "low" models.
 *
 * Runs entirely client-side via @huggingface/transformers (onnxruntime-web
 * under the hood). First load downloads the weights once, transformers.js
 * caches them in IndexedDB — subsequent loads are instant and offline.
 *
 * Primary use case in this app: full-document synthesis to a downloadable
 * audio file. That sidesteps every mobile-browser audio-pipeline issue
 * (codec resampling, AVFoundation warble, tab-mode interrupts) by letting
 * the user play the output in their OS-native audio app.
 */
import { KokoroTTS, env as kokoroEnv } from 'kokoro-js';
import { env as transformersEnv } from '@huggingface/transformers';

/* -------- Self-hosted model delivery --------
 * We serve the Kokoro ONNX + tokenizer + config from our own origin
 * (public/models/onnx-community/Kokoro-82M-v1.0-ONNX/...) instead of
 * letting transformers.js hit huggingface.co. Three reasons:
 *   1. Privacy: no third-party request on first play — the app's claim of
 *      "runs locally on your machine" stays true.
 *   2. Reliability: immune to HF CDN outages, rate limits, or region
 *      blocks. Deployments are fully self-contained.
 *   3. Versioning: the exact weights a user receives are pinned to
 *      whatever we shipped — no silent upstream model changes.
 *
 * IndexedDB caching still kicks in transparently; subsequent loads
 * don't re-download from our origin either.
 */
// ORT wasm — local copy in public/ort/. cdnjs historically 404s on the
// .mjs loader modules that recent onnxruntime-web requires.
kokoroEnv.wasmPaths = '/ort/';

// Resolve transformers.js's fetches to our own origin. With remoteHost =
// '/models/' and remotePathTemplate = '{model}/', a request for model id
// `onnx-community/Kokoro-82M-v1.0-ONNX` with file `onnx/model_quantized.onnx`
// becomes `/models/onnx-community/Kokoro-82M-v1.0-ONNX/onnx/model_quantized.onnx`.
transformersEnv.remoteHost = '/models/';
transformersEnv.remotePathTemplate = '{model}/';
// We still use the browser (IndexedDB) cache to avoid repeat downloads.
transformersEnv.useBrowserCache = true;
// `allowLocalModels` is a Node-only concept (filesystem paths); keep off.
transformersEnv.allowLocalModels = false;

/* -------- fetch() interceptor for kokoro-js voice files --------
 * kokoro-js bakes in a hardcoded huggingface.co URL for its 14 voice .bin
 * style embeddings (see node_modules/kokoro-js/dist/kokoro.js — the loader
 * does NOT honor transformers.js's env.remoteHost). Left alone, that's a
 * third-party request on first play, which contradicts the "runs locally"
 * promise the UI makes.
 *
 * We monkey-patch fetch() at module init so any request that matches the
 * HF voice URL pattern gets rewritten to our own origin. The voice files
 * live in public/models/onnx-community/Kokoro-82M-v1.0-ONNX/voices/ and
 * are shipped with the app bundle (~510 KB each, 7 MB total for 14 voices).
 *
 * kokoro-js also stores fetched voices in a CacheStorage bucket keyed by
 * the request URL (caches.open("kokoro-voices")) — after the first rewrite
 * the file gets cached under our own origin URL, so subsequent loads don't
 * hit the network at all.
 */
if (typeof window !== 'undefined' && typeof window.fetch === 'function') {
  const HF_VOICE_RE =
    /^https?:\/\/huggingface\.co\/onnx-community\/Kokoro-82M-v1\.0-ONNX\/resolve\/main\/voices\/([A-Za-z0-9_-]+\.bin)$/;
  const originalFetch = window.fetch.bind(window);
  window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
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
    return originalFetch(input as any, init);
  }) as typeof fetch;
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
 * Curated subset of Kokoro's ~28 voices. Ordered so the highest-grade
 * voices (A/A+ on the Kokoro-v1.0 rubric) surface first. Anyone who
 * wants the full roster can swap this list for KokoroTTS's built-in
 * `voices` map — but for a reading app, variety beyond ~14 hurts UX.
 */
export const KOKORO_VOICES: KokoroVoice[] = [
  { id: 'af_heart',    name: 'Heart',    description: 'US · Warm female (flagship)', tier: 'Premium' },
  { id: 'af_bella',    name: 'Bella',    description: 'US · Expressive female',      tier: 'Premium' },
  { id: 'af_nicole',   name: 'Nicole',   description: 'US · Soft, intimate female' },
  { id: 'af_sarah',    name: 'Sarah',    description: 'US · Clear neutral female' },
  { id: 'af_nova',     name: 'Nova',     description: 'US · Bright female' },
  { id: 'af_sky',      name: 'Sky',      description: 'US · Calm female' },
  { id: 'am_michael',  name: 'Michael',  description: 'US · Natural male',           tier: 'Premium' },
  { id: 'am_puck',     name: 'Puck',     description: 'US · Playful male' },
  { id: 'am_fenrir',   name: 'Fenrir',   description: 'US · Deep male' },
  { id: 'am_onyx',     name: 'Onyx',     description: 'US · Smooth male' },
  { id: 'bf_emma',     name: 'Emma',     description: 'UK · Refined female',         tier: 'Premium' },
  { id: 'bf_isabella', name: 'Isabella', description: 'UK · Warm female' },
  { id: 'bm_george',   name: 'George',   description: 'UK · Authoritative male' },
  { id: 'bm_fable',    name: 'Fable',    description: 'UK · Narrator male',          tier: 'Premium' },
];

export const DEFAULT_VOICE_ID: VoiceId = 'af_heart';

/** Piper-era alias so existing imports keep working during migration. */
export const PIPER_VOICES = KOKORO_VOICES;

/** Kokoro outputs audio at 24 kHz mono Float32. Exposed for WAV export. */
export const KOKORO_SAMPLE_RATE = 24000;

const MODEL_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX';
/**
 * Quantization choice:
 *   fp32: 325 MB — reference quality, impractical on web
 *   q8:    85 MB — near-fp32 quality, our default for generation
 *   q4:    46 MB — smaller, mild prosody loss
 *   q4f16: 52 MB — compromise
 *
 * q8 wins for a laptop-first generator where audio quality is the
 * whole value proposition.
 */
const DEFAULT_DTYPE: 'fp32' | 'fp16' | 'q8' | 'q4' | 'q4f16' = 'q8';

/** Prefer WebGPU when available (desktop Chrome/Edge/Arc) — ~5–10× faster. */
function detectDevice(): 'webgpu' | 'wasm' {
  if (typeof navigator !== 'undefined' && 'gpu' in navigator) return 'webgpu';
  return 'wasm';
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

export class TTSEngine {
  private static _instance: TTSEngine | null = null;

  private tts: KokoroTTS | null = null;
  private status: ModelStatus = 'idle';
  private currentVoiceId: VoiceId = DEFAULT_VOICE_ID;
  private onProgressCb: ((e: ProgressEvent) => void) | null = null;
  private onStatusCb: ((s: ModelStatus) => void) | null = null;
  private loadPromise: Promise<void> | null = null;

  static getInstance(): TTSEngine {
    if (!TTSEngine._instance) TTSEngine._instance = new TTSEngine();
    return TTSEngine._instance;
  }

  getStatus(): ModelStatus { return this.status; }
  getCurrentVoiceId(): VoiceId { return this.currentVoiceId; }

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

    this._setStatus('initializing');

    this.loadPromise = (async () => {
      try {
        const tts = await KokoroTTS.from_pretrained(MODEL_ID, {
          dtype: DEFAULT_DTYPE,
          device: detectDevice(),
          progress_callback: (p: any) => {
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
        });
        this.tts = tts;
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
  async generate(text: string, voiceId?: VoiceId): Promise<Blob> {
    if (!this.tts || this.status !== 'ready') {
      throw new Error('TTS engine is not ready. Call loadModel() first.');
    }
    const raw = await this.tts.generate(text, {
      voice: (voiceId ?? this.currentVoiceId) as any,
      speed: 1,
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
  ): AsyncGenerator<{ pcm: Float32Array; sampleRate: number; sentence: string }> {
    if (!this.tts || this.status !== 'ready') {
      throw new Error('TTS engine is not ready. Call loadModel() first.');
    }
    const voice = (voiceId ?? this.currentVoiceId) as any;
    for await (const { text: sentence, audio } of this.tts.stream(text, { voice, speed: 1 })) {
      if (onCancel?.()) break;
      yield { pcm: audio.audio, sampleRate: audio.sampling_rate, sentence };
    }
  }

  /** Wipe all Kokoro state and reset the singleton. */
  reset(): void {
    this.tts = null;
    this.status = 'idle';
    this.loadPromise = null;
    TTSEngine._instance = null;
  }

  /* ------- private ------- */
  private _setStatus(s: ModelStatus) {
    this.status = s;
    this.onStatusCb?.(s);
  }
}
