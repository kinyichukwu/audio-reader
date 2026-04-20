/**
 * TTS Web Worker
 * Loads Kokoro-82M ONNX in the browser using kokoro-js.
 * WebGPU is tried first; falls back to wasm automatically.
 *
 * Model files are stored in the Origin Private File System (OPFS) so they
 * survive browser-cache clears. On browsers without OPFS support the standard
 * Cache API is used as a fallback.
 *
 * Messages IN  (main → worker)
 *   { type: 'init',     device: 'webgpu' | 'wasm' }
 *   { type: 'generate', id: string, text: string, voice: string }
 *   { type: 'cancel',   id: string }
 *
 * Messages OUT (worker → main)
 *   { type: 'progress', loaded: number, total: number, file: string }
 *   { type: 'ready' }
 *   { type: 'result',   id: string, audio: ArrayBuffer, sampleRate: number }
 *   { type: 'error',    id?: string, message: string }
 */

import { KokoroTTS } from 'kokoro-js';

/* ------------------------------------------------------------------ */
/* OPFS-backed cache — replaces browser Cache API for model files      */
/* ------------------------------------------------------------------ */

/** Convert a URL to a safe, short filename. */
function urlToFilename(url: string): string {
  const last = url.split('/').pop()?.split('?')[0] ?? 'file';
  // djb2 hash of the full URL to avoid collisions
  let h = 5381;
  for (let i = 0; i < url.length; i++) {
    h = (((h << 5) + h) + url.charCodeAt(i)) >>> 0;
  }
  return `${last.slice(0, 180)}-${h.toString(16)}`;
}

const OPFS_DIR = 'hf-model-cache';

class OPFSCache {
  private async dir(): Promise<FileSystemDirectoryHandle> {
    const root = await navigator.storage.getDirectory();
    return root.getDirectoryHandle(OPFS_DIR, { create: true });
  }

  async match(request: RequestInfo | URL): Promise<Response | undefined> {
    const url = request instanceof Request ? request.url : String(request);
    const name = urlToFilename(url);
    try {
      const dir = await this.dir();
      const fh = await dir.getFileHandle(name);
      const file = await fh.getFile();
      // Read stored content-type from a sidecar metadata file
      let ct = 'application/octet-stream';
      try {
        const mh = await dir.getFileHandle(name + '.ct');
        ct = await (await mh.getFile()).text();
      } catch { /* no sidecar */ }
      return new Response(file, { status: 200, headers: { 'Content-Type': ct } });
    } catch {
      return undefined;
    }
  }

  async put(request: RequestInfo | URL, response: Response): Promise<void> {
    const url = request instanceof Request ? request.url : String(request);
    const name = urlToFilename(url);
    try {
      const dir = await this.dir();
      const ct = response.headers.get('Content-Type') ?? 'application/octet-stream';
      const buf = await response.arrayBuffer();

      // Write file
      const fh = await dir.getFileHandle(name, { create: true });
      const wr = await fh.createWritable();
      await wr.write(buf);
      await wr.close();

      // Write content-type sidecar
      const mh = await dir.getFileHandle(name + '.ct', { create: true });
      const mw = await mh.createWritable();
      await mw.write(ct);
      await mw.close();
    } catch (e) {
      console.warn('[tts.worker] OPFS put failed:', e);
    }
  }

  // Stubs for the Cache interface (transformers.js only uses match + put)
  async add(_r: RequestInfo | URL): Promise<void> {}
  async addAll(_r: RequestInfo[]): Promise<void> {}
  async delete(_r: RequestInfo | URL): Promise<boolean> { return false; }
  async keys(): Promise<readonly Request[]> { return []; }
  async matchAll(): Promise<readonly Response[]> { return []; }
}

class OPFSCacheStorage {
  private store = new Map<string, OPFSCache>();

  async open(name: string): Promise<OPFSCache> {
    if (!this.store.has(name)) this.store.set(name, new OPFSCache());
    return this.store.get(name)!;
  }

  async has(name: string): Promise<boolean> { return this.store.has(name); }
  async delete(name: string): Promise<boolean> { return this.store.delete(name); }
  async keys(): Promise<string[]> { return [...this.store.keys()]; }
  async match(_r: RequestInfo | URL): Promise<Response | undefined> { return undefined; }
}

/** Install OPFS as the cache backend if the browser supports it. */
function installOPFSCache(): boolean {
  try {
    if (!('storage' in self.navigator) || !('getDirectory' in self.navigator.storage)) {
      return false;
    }
    (globalThis as any).caches = new OPFSCacheStorage();
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* Worker logic                                                         */
/* ------------------------------------------------------------------ */

let tts: KokoroTTS | null = null;
const cancelledIds = new Set<string>();

self.onmessage = async (event: MessageEvent) => {
  const msg = event.data as
    | { type: 'init'; device: 'webgpu' | 'wasm' }
    | { type: 'generate'; id: string; text: string; voice: string }
    | { type: 'cancel'; id: string };

  /* ---- init ---- */
  if (msg.type === 'init') {
    const usingOPFS = installOPFSCache();
    // fp16 on WebGPU gives noticeably better audio than q8 at a small size cost.
    // q8 stays on WASM where fp16 is too slow.
    const dtype = msg.device === 'webgpu' ? 'fp16' : 'q8';
    console.log(`[tts.worker] Device: ${msg.device} · dtype: ${dtype} · storage: ${usingOPFS ? 'OPFS' : 'Cache API'}`);

    try {
      tts = await KokoroTTS.from_pretrained(
        'onnx-community/Kokoro-82M-v1.0-ONNX',
        {
          dtype,
          device: msg.device,
          progress_callback: (p: any) => {
            if (p.status === 'progress') {
              self.postMessage({ type: 'progress', loaded: p.loaded ?? 0, total: p.total ?? 0, file: p.file ?? '' });
            } else if (p.status === 'done') {
              self.postMessage({ type: 'progress', loaded: p.total ?? 0, total: p.total ?? 0, file: p.file ?? '' });
            }
          },
        }
      );
      self.postMessage({ type: 'ready' });
    } catch (err) {
      self.postMessage({ type: 'error', message: String(err) });
    }
    return;
  }

  /* ---- cancel ---- */
  if (msg.type === 'cancel') {
    cancelledIds.add(msg.id);
    return;
  }

  /* ---- generate ---- */
  if (msg.type === 'generate') {
    if (!tts) {
      self.postMessage({ type: 'error', id: msg.id, message: 'Model not loaded yet.' });
      return;
    }
    if (cancelledIds.has(msg.id)) { cancelledIds.delete(msg.id); return; }
    try {
      const result = await tts.generate(msg.text, { voice: msg.voice as any });
      if (cancelledIds.has(msg.id)) { cancelledIds.delete(msg.id); return; }

      // result.audio is a Float32Array — it is a VIEW on a larger buffer
      // (kokoro-js uses pooled allocations). We must copy just the real samples,
      // otherwise the main thread reads garbage bytes past the valid range
      // and the audio sounds distorted / noisy.
      const src = result.audio as Float32Array;
      const clean = new Float32Array(src.length);
      clean.set(src);
      const audioBuffer = clean.buffer as ArrayBuffer;

      const sampleRate: number = (result as any).sampling_rate ?? 24000;
      self.postMessage(
        { type: 'result', id: msg.id, audio: audioBuffer, sampleRate },
        { transfer: [audioBuffer] }
      );
    } catch (err) {
      self.postMessage({ type: 'error', id: msg.id, message: String(err) });
    }
  }
};
