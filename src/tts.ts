/**
 * TTSEngine — thin wrapper around @mintplex-labs/piper-tts-web.
 *
 * Piper is a VITS-based TTS engine designed for realtime CPU inference.
 * "Low"-quality models are ~20 MB each and cached automatically in OPFS
 * (survives cache clears). Generation runs in an internal Web Worker
 * via onnxruntime-web WASM — no WebGPU dependency, works on all phones.
 */
import {
  TtsSession,
  download as pDownload,
  remove as pRemove,
  stored as pStored,
  flush as pFlush,
  type VoiceId,
  type Progress,
} from '@mintplex-labs/piper-tts-web';

export type ModelStatus = 'idle' | 'initializing' | 'ready' | 'error';

export interface ProgressEvent {
  loaded: number;
  total: number;
  file: string;
  /** 0–1 overall fraction */
  fraction: number;
}

/** Curated list of low-quality (~20 MB) English Piper voices. */
export const PIPER_VOICES: Array<{
  id: VoiceId;
  name: string;
  description: string;
  tier?: 'Premium';
}> = [
  { id: 'en_US-amy-low',                       name: 'Amy',     description: 'US · Warm female',      tier: 'Premium' },
  { id: 'en_US-lessac-low',                    name: 'Lessac',  description: 'US · Clear neutral female' },
  { id: 'en_US-ryan-low',                      name: 'Ryan',    description: 'US · Natural male' },
  { id: 'en_US-danny-low',                     name: 'Danny',   description: 'US · Deep male' },
  { id: 'en_US-kathleen-low',                  name: 'Kathleen', description: 'US · Soft female' },
  { id: 'en_GB-alan-low',                      name: 'Alan',    description: 'UK · British male' },
  { id: 'en_GB-southern_english_female-low',   name: 'Ivy',     description: 'UK · Southern female' },
];

export const DEFAULT_VOICE_ID: VoiceId = 'en_US-amy-low';

/**
 * WASM asset locations.
 *
 * onnxruntime-web 1.18.0 on cdnjs (the library's default) is missing the
 * `ort-wasm-simd-threaded.jsep.mjs` loader module, which makes
 * `TtsSession.create` fail with "no available backend found". We copy the
 * files to `public/ort/` at build time (see vite static assets) and point
 * the runtime at that origin-local path — bonus: no third-party fetch, and
 * the PWA service worker can precache them for offline use later.
 *
 * Piper-phonemize WASM is still served from jsdelivr because the upstream
 * package isn't on npm and the file is tiny; if we want full offline later,
 * we can mirror it here too.
 */
const WASM_PATHS = {
  onnxWasm: '/ort/',
  piperData: 'https://cdn.jsdelivr.net/npm/@diffusionstudio/piper-wasm@1.0.0/build/piper_phonemize.data',
  piperWasm: 'https://cdn.jsdelivr.net/npm/@diffusionstudio/piper-wasm@1.0.0/build/piper_phonemize.wasm',
};

/** Returns a known valid voice id — falls back to DEFAULT if the input isn't recognised. */
export function normalizeVoiceId(voiceId: string | undefined | null): VoiceId {
  if (!voiceId) return DEFAULT_VOICE_ID;
  return PIPER_VOICES.some((v) => v.id === voiceId) ? (voiceId as VoiceId) : DEFAULT_VOICE_ID;
}

/** Clear every cached Piper voice from OPFS. */
export async function deleteModelFromStorage(): Promise<void> {
  try { await pFlush(); } catch { /* ignore */ }
}

export class TTSEngine {
  private static _instance: TTSEngine | null = null;

  private session: TtsSession | null = null;
  private status: ModelStatus = 'idle';
  private currentVoiceId: VoiceId = DEFAULT_VOICE_ID;
  private onProgressCb: ((e: ProgressEvent) => void) | null = null;
  private onStatusCb: ((s: ModelStatus) => void) | null = null;
  private loadPromise: Promise<void> | null = null;

  static getInstance(): TTSEngine {
    if (!TTSEngine._instance) TTSEngine._instance = new TTSEngine();
    return TTSEngine._instance;
  }

  getStatus(): ModelStatus {
    return this.status;
  }

  getCurrentVoiceId(): VoiceId {
    return this.currentVoiceId;
  }

  /**
   * Load a voice model (downloads if not already in OPFS).
   * Safe to call repeatedly — resolves immediately if the same voice is already loaded.
   */
  async loadVoice(
    voiceId: VoiceId,
    onProgress?: (e: ProgressEvent) => void,
    onStatus?: (s: ModelStatus) => void,
  ): Promise<void> {
    if (onProgress) this.onProgressCb = onProgress;
    if (onStatus)   this.onStatusCb   = onStatus;

    // Already loaded the right voice — just re-emit status
    if (this.status === 'ready' && this.currentVoiceId === voiceId && this.session) {
      this._setStatus('ready');
      return;
    }

    // A load is in flight — wait for it (and maybe chain a switch after)
    if (this.loadPromise && this.currentVoiceId === voiceId) {
      return this.loadPromise;
    }

    this.currentVoiceId = voiceId;
    this._setStatus('initializing');

    this.loadPromise = (async () => {
      try {
        const session = await TtsSession.create({
          voiceId,
          wasmPaths: WASM_PATHS,
          progress: (p: Progress) => {
            const fraction = p.total > 0 ? Math.min(1, p.loaded / p.total) : 0;
            this.onProgressCb?.({
              loaded: p.loaded,
              total: p.total,
              file: p.url.split('/').pop() ?? p.url,
              fraction,
            });
          },
        });
        this.session = session;
        this._setStatus('ready');
      } catch (err) {
        console.error('[TTSEngine] loadVoice failed:', err);
        this.session = null;
        this._setStatus('error');
        throw err instanceof Error ? err : new Error(String(err));
      } finally {
        this.loadPromise = null;
      }
    })();

    return this.loadPromise;
  }

  /** Generate a WAV blob for a sentence. Requires loadVoice() to have succeeded. */
  async generate(text: string): Promise<Blob> {
    if (!this.session || this.status !== 'ready') {
      throw new Error('TTS engine is not ready. Call loadVoice() first.');
    }
    return this.session.predict(text);
  }

  /** Return the voice ids currently cached in OPFS. */
  async listStored(): Promise<string[]> {
    try { return await pStored(); } catch { return []; }
  }

  /** Prefetch a voice model without activating it. */
  async prefetch(voiceId: VoiceId, onProgress?: (e: ProgressEvent) => void): Promise<void> {
    await pDownload(voiceId, (p: Progress) => {
      const fraction = p.total > 0 ? Math.min(1, p.loaded / p.total) : 0;
      onProgress?.({
        loaded: p.loaded,
        total: p.total,
        file: p.url.split('/').pop() ?? p.url,
        fraction,
      });
    });
  }

  /** Remove a specific voice's files from OPFS. */
  async removeVoice(voiceId: VoiceId): Promise<void> {
    try { await pRemove(voiceId); } catch { /* ignore */ }
  }

  /** Wipe all Piper data and reset the singleton so the next load re-downloads. */
  reset(): void {
    this.session = null;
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
