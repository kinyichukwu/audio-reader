/**
 * TTS Web Worker
 * Loads Kokoro-82M ONNX in the browser using kokoro-js / @huggingface/transformers.
 * WebGPU is tried first; falls back to wasm automatically via the device override.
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

let tts: KokoroTTS | null = null;
let cancelledIds = new Set<string>();

self.onmessage = async (event: MessageEvent) => {
  const msg = event.data as
    | { type: 'init'; device: 'webgpu' | 'wasm' }
    | { type: 'generate'; id: string; text: string; voice: string }
    | { type: 'cancel'; id: string };

  if (msg.type === 'init') {
    try {
      tts = await KokoroTTS.from_pretrained(
        'onnx-community/Kokoro-82M-v1.0-ONNX',
        {
          dtype: 'q8',
          device: msg.device,
          progress_callback: (p: any) => {
            if (p.status === 'progress') {
              self.postMessage({
                type: 'progress',
                loaded: p.loaded ?? 0,
                total: p.total ?? 0,
                file: p.file ?? '',
              });
            } else if (p.status === 'done') {
              // individual file finished — emit total progress if available
              self.postMessage({
                type: 'progress',
                loaded: p.total ?? 0,
                total: p.total ?? 0,
                file: p.file ?? '',
              });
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

  if (msg.type === 'cancel') {
    cancelledIds.add(msg.id);
    return;
  }

  if (msg.type === 'generate') {
    if (!tts) {
      self.postMessage({ type: 'error', id: msg.id, message: 'Model not loaded yet.' });
      return;
    }
    if (cancelledIds.has(msg.id)) {
      cancelledIds.delete(msg.id);
      return;
    }
    try {
      // Cast voice to any — kokoro-js uses a strict union but values are runtime strings
      const result = await tts.generate(msg.text, { voice: msg.voice as any });
      if (cancelledIds.has(msg.id)) {
        cancelledIds.delete(msg.id);
        return;
      }
      // result.audio is a Float32Array; transfer the underlying ArrayBuffer
      const audioBuffer = result.audio.buffer.slice(0) as ArrayBuffer;
      const sampleRate: number = (result as any).sampling_rate ?? 24000;
      // Use options form of postMessage so transfer is handled correctly in a Worker
      self.postMessage(
        { type: 'result', id: msg.id, audio: audioBuffer, sampleRate },
        { transfer: [audioBuffer] }
      );
    } catch (err) {
      self.postMessage({ type: 'error', id: msg.id, message: String(err) });
    }
  }
};
