/**
 * TTSEngine
 * Singleton that manages the Web Worker lifecycle.
 *
 * Usage:
 *   const engine = TTSEngine.getInstance();
 *   await engine.init(onProgress, onStatus);
 *   const { audio, sampleRate } = await engine.generate(text, voice);
 */

export type ModelStatus = 'idle' | 'initializing' | 'ready' | 'error';

export interface ProgressEvent {
  loaded: number;
  total: number;
  file: string;
  /** 0–1 overall fraction (approximated) */
  fraction: number;
}

type PendingResolve = (value: { audio: ArrayBuffer; sampleRate: number }) => void;
type PendingReject  = (reason: Error) => void;

/** Delete all model files from OPFS (and fall back to clearing Cache API). */
export async function deleteModelFromStorage(): Promise<void> {
  // 1. OPFS — this is where the worker stores files when supported
  if ('storage' in navigator && 'getDirectory' in navigator.storage) {
    try {
      const root = await navigator.storage.getDirectory();
      await root.removeEntry('hf-model-cache', { recursive: true });
    } catch { /* dir may not exist */ }
  }
  // 2. Cache API fallback — clear the transformers-cache bucket too
  try {
    if ('caches' in self) await caches.delete('transformers-cache');
  } catch { /* ignore */ }
}

export class TTSEngine {
  private static _instance: TTSEngine | null = null;

  private worker: Worker | null = null;
  private status: ModelStatus = 'idle';
  private initResolvers: Array<() => void> = [];
  private initRejectors: Array<(e: Error) => void> = [];
  private pending = new Map<string, { resolve: PendingResolve; reject: PendingReject }>();
  private onProgressCb: ((e: ProgressEvent) => void) | null = null;
  private onStatusCb: ((s: ModelStatus) => void) | null = null;
  private idCounter = 0;

  static getInstance(): TTSEngine {
    if (!TTSEngine._instance) TTSEngine._instance = new TTSEngine();
    return TTSEngine._instance;
  }

  /** Returns true if WebGPU looks available in this browser. */
  static async supportsWebGPU(): Promise<boolean> {
    try {
      if (!('gpu' in navigator)) return false;
      const adapter = await (navigator as any).gpu.requestAdapter();
      return !!adapter;
    } catch {
      return false;
    }
  }

  /** Current status without subscribing. */
  getStatus(): ModelStatus {
    return this.status;
  }

  /**
   * Download / warm-up the model.
   * Safe to call multiple times — resolves immediately if already ready.
   */
  async init(
    onProgress?: (e: ProgressEvent) => void,
    onStatus?: (s: ModelStatus) => void
  ): Promise<void> {
    if (onProgress) this.onProgressCb = onProgress;
    if (onStatus)   this.onStatusCb   = onStatus;

    if (this.status === 'ready') return;

    if (this.status === 'initializing') {
      // Already warming up — just attach to the same promise
      return new Promise<void>((res, rej) => {
        this.initResolvers.push(res);
        this.initRejectors.push(rej);
      });
    }

    this._setStatus('initializing');

    const device = (await TTSEngine.supportsWebGPU()) ? 'webgpu' : 'wasm';

    this.worker = new Worker(
      new URL('./tts.worker.ts', import.meta.url),
      { type: 'module' }
    );

    this.worker.onmessage = (e: MessageEvent) => this._handleMessage(e.data);
    this.worker.onerror   = (e: ErrorEvent) => {
      const err = new Error(e.message || 'Worker error');
      this._setStatus('error');
      this.initRejectors.forEach(r => r(err));
      this.initRejectors = [];
      this.initResolvers = [];
      this.pending.forEach(({ reject }) => reject(err));
      this.pending.clear();
    };

    this.worker.postMessage({ type: 'init', device });

    return new Promise<void>((res, rej) => {
      this.initResolvers.push(res);
      this.initRejectors.push(rej);
    });
  }

  /**
   * Generate audio for a sentence.
   * Returns an ArrayBuffer of Float32 PCM and the sample rate.
   */
  async generate(text: string, voice: string): Promise<{ audio: ArrayBuffer; sampleRate: number }> {
    if (this.status !== 'ready' || !this.worker) {
      throw new Error('TTS engine is not ready.');
    }
    const id = String(++this.idCounter);
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker!.postMessage({ type: 'generate', id, text, voice });
    });
  }

  /** Cancel any pending generation for the given id (best-effort). */
  cancel(id: string) {
    if (this.worker) this.worker.postMessage({ type: 'cancel', id });
    this.pending.delete(id);
  }

  /**
   * Tear down the worker and reset the singleton so the next call to
   * getInstance() + init() starts fresh (re-downloads if model was deleted).
   */
  reset() {
    try { this.worker?.terminate(); } catch { /* ignore */ }
    this.worker = null;
    this.status = 'idle';
    this.pending.forEach(({ reject }) => reject(new Error('Engine reset.')));
    this.pending.clear();
    this.initResolvers = [];
    this.initRejectors = [];
    TTSEngine._instance = null;
  }

  /* ------- private ------- */

  private _setStatus(s: ModelStatus) {
    this.status = s;
    this.onStatusCb?.(s);
  }

  private _handleMessage(data: any) {
    switch (data.type) {
      case 'progress': {
        const fraction = data.total > 0 ? Math.min(1, data.loaded / data.total) : 0;
        this.onProgressCb?.({ loaded: data.loaded, total: data.total, file: data.file, fraction });
        break;
      }
      case 'ready': {
        this._setStatus('ready');
        this.initResolvers.forEach(r => r());
        this.initResolvers = [];
        this.initRejectors = [];
        break;
      }
      case 'result': {
        const entry = this.pending.get(data.id);
        if (entry) {
          this.pending.delete(data.id);
          entry.resolve({ audio: data.audio, sampleRate: data.sampleRate });
        }
        break;
      }
      case 'error': {
        const err = new Error(data.message || 'Unknown TTS error');
        if (data.id) {
          const entry = this.pending.get(data.id);
          if (entry) { this.pending.delete(data.id); entry.reject(err); }
        } else {
          // global init error
          this._setStatus('error');
          this.initRejectors.forEach(r => r(err));
          this.initRejectors = [];
          this.initResolvers = [];
        }
        break;
      }
    }
  }
}
