/**
 * audio.ts — PCM concatenation + WAV encoding.
 *
 * Kokoro emits Float32 samples at 24 kHz mono per sentence. To produce a
 * downloadable file we:
 *   1. Collect the per-sentence Float32Arrays (in order),
 *   2. Optionally insert inter-sentence silence for comfortable pacing,
 *   3. Concatenate into one long buffer,
 *   4. Encode as 16-bit PCM WAV (universally playable — QuickTime, Apple
 *      Music, Files, VLC, every Android music app, Windows Media Player).
 *
 * WAV is deliberately uncompressed here. An hour of 24 kHz mono 16-bit
 * PCM is ~170 MB. That's fine for laptop-class use (the whole point of
 * the "download and play locally" flow).
 *
 * MP3 export is now supported via lamejs for 10x smaller files.
 */

/**
 * Concatenate a list of Float32 PCM buffers, optionally padding silence
 * between them. `silenceMs` is measured at the given `sampleRate`.
 */
export function concatPcm(
  chunks: Float32Array[],
  sampleRate: number,
  silenceMs = 120,
): Float32Array {
  const silenceSamples = Math.max(0, Math.round((silenceMs / 1000) * sampleRate));
  const silence = new Float32Array(silenceSamples);

  let total = 0;
  for (let i = 0; i < chunks.length; i++) {
    total += chunks[i].length;
    if (i < chunks.length - 1) total += silence.length;
  }

  const out = new Float32Array(total);
  let off = 0;
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i], off);
    off += chunks[i].length;
    if (i < chunks.length - 1) {
      out.set(silence, off);
      off += silence.length;
    }
  }
  return out;
}

/**
 * Encode a mono Float32 buffer as a 16-bit PCM WAV (RIFF/WAVE) Blob.
 *
 * Header layout (44 bytes):
 *   "RIFF" + uint32 fileSize - 8
 *   "WAVE"
 *   "fmt " + uint32 16 + uint16 1 (PCM) + uint16 1 (channels) +
 *     uint32 sampleRate + uint32 byteRate + uint16 blockAlign +
 *     uint16 16 (bits/sample)
 *   "data" + uint32 pcmByteLength + <int16 samples>
 */
export function encodeWav(samples: Float32Array, sampleRate: number): Blob {
  const numChannels = 1;
  const bitsPerSample = 16;
  const bytesPerSample = bitsPerSample / 8;
  const blockAlign = numChannels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataBytes = samples.length * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  let p = 0;
  const writeStr = (s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(p++, s.charCodeAt(i));
  };
  const u32 = (v: number) => { view.setUint32(p, v, true); p += 4; };
  const u16 = (v: number) => { view.setUint16(p, v, true); p += 2; };

  writeStr('RIFF');
  u32(36 + dataBytes);
  writeStr('WAVE');
  writeStr('fmt ');
  u32(16);
  u16(1);            // PCM
  u16(numChannels);
  u32(sampleRate);
  u32(byteRate);
  u16(blockAlign);
  u16(bitsPerSample);
  writeStr('data');
  u32(dataBytes);

  // Float32 [-1, 1] → Int16 little-endian. clamp to be safe.
  for (let i = 0; i < samples.length; i++) {
    let s = samples[i];
    if (s > 1) s = 1; else if (s < -1) s = -1;
    view.setInt16(p, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    p += 2;
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

/**
 * Wrap raw little-endian 16-bit mono PCM bytes directly in a 44-byte
 * RIFF/WAVE Blob with zero per-sample conversion loop. Used by the Int16
 * fast path on `/api/generate` (50% less Wi-Fi traffic on mobile).
 */
export function encodeWavFromInt16(int16Bytes: Uint8Array, sampleRate: number): Blob {
  return new Blob([wavHeader(int16Bytes.byteLength, sampleRate), int16Bytes as BlobPart], { type: 'audio/wav' });
}

function wavHeader(dataBytes: number, sampleRate: number): ArrayBuffer {
  const numChannels = 1;
  const bitsPerSample = 16;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const byteRate = sampleRate * blockAlign;
  const header = new ArrayBuffer(44);
  const view = new DataView(header);

  let p = 0;
  const writeStr = (s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(p++, s.charCodeAt(i));
  };
  const u32 = (v: number) => { view.setUint32(p, v, true); p += 4; };
  const u16 = (v: number) => { view.setUint16(p, v, true); p += 2; };

  writeStr('RIFF');
  u32(36 + dataBytes);
  writeStr('WAVE');
  writeStr('fmt ');
  u32(16);
  u16(1);
  u16(numChannels);
  u32(sampleRate);
  u32(byteRate);
  u16(blockAlign);
  u16(bitsPerSample);
  writeStr('data');
  u32(dataBytes);

  return header;
}

/** Keep completed audio as immutable PCM16 blobs instead of retaining all
 * Float32 model output and making another full-size copy at the end. */
export class WavWriter {
  private readonly parts: Blob[] = [];
  private readonly gap: Blob;
  private bytes = 0;

  constructor(private readonly sampleRate: number, silenceMs: number) {
    this.gap = new Blob([new Int16Array(Math.max(0, Math.round(sampleRate * silenceMs / 1000)))]);
  }

  append(samples: Float32Array) {
    const gapBytes = this.bytes ? this.gap.size : 0;
    const size = this.bytes + gapBytes + samples.length * 2;
    if (size > 0xffffffff - 36) throw new Error('WAV size limit reached. Export by chapter.');
    if (gapBytes) this.parts.push(this.gap);
    this.parts.push(encodeWav(samples, this.sampleRate).slice(44));
    this.bytes = size;
  }

  finish(): Blob {
    return new Blob([wavHeader(this.bytes, this.sampleRate), ...this.parts], { type: 'audio/wav' });
  }
}


/**
 * Inline Web Worker source — converts a Float32Array to Int16Array.
 * Runs inside a blob-URL worker so no extra build artefact is needed.
 */
const ENCODE_WORKER_SRC = `
self.onmessage = function(e) {
  const { samples, id } = e.data;
  const int16 = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    let s = samples[i];
    if (s > 1) s = 1; else if (s < -1) s = -1;
    int16[i] = s < 0 ? (s * 0x8000) : (s * 0x7fff);
  }
  self.postMessage({ int16, id }, [int16.buffer]);
};
`;

/**
 * Worker for MP3 encoding. Uses lamejs (loaded via CDN for PWA portability).
 */
// Worker source is a function so `origin` is baked in at call time.
// importScripts() with a bare path like '/lamejs/lame.min.js' resolves
// against the blob URL's opaque origin in modern browsers and fails with
// "The URL is invalid". Using the full absolute URL fixes it.
const buildMp3WorkerSrc = (origin: string) => `
self.importScripts('${origin}/lamejs/lame.min.js');

self.onmessage = function(e) {
  const { chunks, sampleRate, bitRate, silenceMs } = e.data;
  const encoder = new self.lamejs.Mp3Encoder(1, sampleRate, bitRate || 128);
  const silenceSamples = Math.max(0, Math.round((silenceMs / 1000) * sampleRate));
  const silenceBuf = new Int16Array(silenceSamples);

  for (let i = 0; i < chunks.length; i++) {
    const float32 = chunks[i];
    const int16 = new Int16Array(float32.length);
    for (let j = 0; j < float32.length; j++) {
      let s = float32[j];
      if (s > 1) s = 1; else if (s < -1) s = -1;
      int16[j] = s < 0 ? (s * 0x8000) : (s * 0x7fff);
    }

    const mp3 = encoder.encodeBuffer(int16);
    if (mp3.length > 0) {
      const copy = new Uint8Array(mp3.length);
      copy.set(mp3);
      self.postMessage({ type: 'chunk', data: copy.buffer }, [copy.buffer]);
    }

    if (i < chunks.length - 1 && silenceSamples > 0) {
      const smp3 = encoder.encodeBuffer(silenceBuf);
      if (smp3.length > 0) {
        const copy = new Uint8Array(smp3.length);
        copy.set(smp3);
        self.postMessage({ type: 'chunk', data: copy.buffer }, [copy.buffer]);
      }
    }

    if (i % 10 === 0) self.postMessage({ type: 'progress', index: i, total: chunks.length });
  }

  const final = encoder.flush();
  if (final.length > 0) {
    const copy = new Uint8Array(final.length);
    copy.set(final);
    self.postMessage({ type: 'chunk', data: copy.buffer }, [copy.buffer]);
  }

  self.postMessage({ type: 'done' });
};
`;


/**
 * Encode a list of per-sentence Float32 PCM chunks as a 16-bit WAV Blob.
 *
 * Unlike `encodeWav()` this never allocates a single giant buffer:
 *   • The WAV is assembled as a multi-part Blob (header + N int16 chunks +
 *     silence fillers) so each individual allocation is at most one sentence.
 *   • Float32→Int16 conversion is parallelised across up to
 *     `navigator.hardwareConcurrency` Web Workers (typically 8-16×) which
 *     gives roughly an order-of-magnitude speed-up on multi-core machines.
 *   • Float32 buffers are *transferred* (zero-copy) into the workers, halving
 *     peak memory vs. the copy-then-encode approach.
 *
 * The returned Promise resolves once all workers are done and the Blob is
 * built. Call `downloadBlob(await encodeWavFromChunks(...), filename)` to
 * save it.
 */
export async function encodeWavFromChunks(
  chunks: Float32Array[],
  sampleRate: number,
  silenceMs = 120,
): Promise<Blob> {
  if (chunks.length === 0) throw new Error('No PCM chunks to encode');

  const silenceSamples = Math.max(0, Math.round((silenceMs / 1000) * sampleRate));

  // Total sample count is needed upfront for the WAV header.
  let totalSamples = 0;
  for (let i = 0; i < chunks.length; i++) {
    totalSamples += chunks[i].length;
    if (i < chunks.length - 1) totalSamples += silenceSamples;
  }

  // Build the 44-byte WAV header.
  const dataBytes = totalSamples * 2; // 16-bit → 2 bytes per sample
  const header = new ArrayBuffer(44);
  const v = new DataView(header);
  let p = 0;
  const ws = (s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(p++, s.charCodeAt(i)); };
  const u32 = (n: number) => { v.setUint32(p, n, true); p += 4; };
  const u16 = (n: number) => { v.setUint16(p, n, true); p += 2; };
  ws('RIFF'); u32(36 + dataBytes); ws('WAVE');
  ws('fmt '); u32(16); u16(1); u16(1);            // PCM, mono
  u32(sampleRate); u32(sampleRate * 2); u16(2); u16(16); // byteRate, blockAlign, bitsPerSample
  ws('data'); u32(dataBytes);

  // Spawn a pool of workers and distribute chunks across them.
  const workerCount = Math.min(chunks.length, navigator.hardwareConcurrency || 4);
  const blobUrl = URL.createObjectURL(
    new Blob([ENCODE_WORKER_SRC], { type: 'application/javascript' }),
  );
  const pool = Array.from({ length: workerCount }, () => new Worker(blobUrl));
  const int16Results = new Array<Int16Array>(chunks.length);

  try {
    // Each coroutine owns one worker and pulls the next unstarted chunk.
    // `next` is incremented synchronously (JS is single-threaded at the
    // microtask level) so there is no race despite concurrent coroutines.
    let next = 0;
    await Promise.all(
      pool.map(async (worker) => {
        while (true) {
          const idx = next++;
          if (idx >= chunks.length) break;
          const chunk = chunks[idx];
          int16Results[idx] = await new Promise<Int16Array>((resolve) => {
            worker.onmessage = (e) => resolve(e.data.int16);
            // Transfer the buffer — zero-copy and halves peak memory.
            worker.postMessage({ samples: chunk, id: idx }, [chunk.buffer]);
          });
        }
      }),
    );
  } finally {
    pool.forEach((w) => w.terminate());
    URL.revokeObjectURL(blobUrl);
  }

  // Assemble the final Blob without any further large allocation.
  const silenceInt16 = silenceSamples > 0 ? new Int16Array(silenceSamples) : null;
  const parts: (ArrayBuffer | Int16Array)[] = [header];
  for (let i = 0; i < int16Results.length; i++) {
    parts.push(int16Results[i]);
    if (i < int16Results.length - 1 && silenceInt16) parts.push(silenceInt16);
  }
  return new Blob(parts as BlobPart[], { type: 'audio/wav' });
}

/**
 * Stream-encode a list of PCM chunks as a WAV file.
 * Yields the header immediately, then chunks as they are converted in parallel.
 */
export function encodeWavStream(
  chunks: Float32Array[],
  sampleRate: number,
  silenceMs = 120,
): ReadableStream<Uint8Array> {
  const silenceSamples = Math.max(0, Math.round((silenceMs / 1000) * sampleRate));
  let totalSamples = 0;
  for (let i = 0; i < chunks.length; i++) {
    totalSamples += chunks[i].length;
    if (i < chunks.length - 1) totalSamples += silenceSamples;
  }

  // Header
  const dataBytes = totalSamples * 2;
  const header = new ArrayBuffer(44);
  const v = new DataView(header);
  let p = 0;
  const ws = (s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(p++, s.charCodeAt(i)); };
  const u32 = (n: number) => { v.setUint32(p, n, true); p += 4; };
  const u16 = (n: number) => { v.setUint16(p, n, true); p += 2; };
  ws('RIFF'); u32(36 + dataBytes); ws('WAVE');
  ws('fmt '); u32(16); u16(1); u16(1);
  u32(sampleRate); u32(sampleRate * 2); u16(2); u16(16);
  ws('data'); u32(dataBytes);

  return new ReadableStream({
    async start(controller) {
      controller.enqueue(new Uint8Array(header));
      
      const workerCount = Math.min(chunks.length, navigator.hardwareConcurrency || 4);
      const blobUrl = URL.createObjectURL(new Blob([ENCODE_WORKER_SRC], { type: 'application/javascript' }));
      const pool = Array.from({ length: workerCount }, () => new Worker(blobUrl));
      
      const silenceInt16 = silenceSamples > 0 ? new Int16Array(silenceSamples) : null;
      let nextToEmit = 0;
      const results = new Map<number, Int16Array>();

      try {
        await new Promise<void>((resolve, reject) => {
          let nextToAssign = 0;
          let completed = 0;

          pool.forEach((worker) => {
            const assign = () => {
              if (nextToAssign >= chunks.length) return;
              const idx = nextToAssign++;
              const chunk = chunks[idx];
              worker.onmessage = (e) => {
                results.set(idx, e.data.int16);
                // Emit what we can in order
                while (results.has(nextToEmit)) {
                  controller.enqueue(new Uint8Array(results.get(nextToEmit)!.buffer));
                  results.delete(nextToEmit);
                  if (nextToEmit < chunks.length - 1 && silenceInt16) {
                    controller.enqueue(new Uint8Array(silenceInt16.buffer));
                  }
                  nextToEmit++;
                }
                completed++;
                if (completed === chunks.length) resolve();
                else assign();
              };
              worker.onerror = reject;
              worker.postMessage({ samples: chunk, id: idx }, [chunk.buffer]);
            };
            assign();
          });
        });
        controller.close();
      } catch (err) {
        controller.error(err);
      } finally {
        pool.forEach(w => w.terminate());
        URL.revokeObjectURL(blobUrl);
      }
    }
  });
}


/**
 * Encode a list of PCM chunks as an MP3 Blob.
 * 10x smaller than WAV but requires a heavy CPU pass.
 */
export async function encodeMp3FromChunks(
  chunks: Float32Array[],
  sampleRate: number,
  silenceMs = 120,
  bitRate = 128,
  onProgress?: (idx: number, total: number) => void,
): Promise<Blob> {
  const blobUrl = URL.createObjectURL(
    new Blob([buildMp3WorkerSrc(self.location.origin)], { type: 'application/javascript' }),
  );
  const worker = new Worker(blobUrl);

  try {
    return await new Promise<Blob>((resolve, reject) => {
      const chunks_collected: Uint8Array[] = [];
      worker.onmessage = (e) => {
        if (e.data.type === 'progress') {
          onProgress?.(e.data.index, e.data.total);
        } else if (e.data.type === 'chunk') {
          chunks_collected.push(new Uint8Array(e.data.data));
        } else if (e.data.type === 'done') {
          let total = 0;
          for (const c of chunks_collected) total += c.length;
          const result = new Uint8Array(total);
          let off = 0;
          for (const c of chunks_collected) { result.set(c, off); off += c.length; }
          resolve(new Blob([result], { type: 'audio/mp3' }));
        }
      };
      worker.onerror = reject;
      // Note: we don't transfer the buffers here because we need them
      // for the next worker or to keep them in IDB. If memory is tight,
      // the caller should manage this.
      worker.postMessage({ chunks, sampleRate, bitRate, silenceMs });
    });
  } finally {
    worker.terminate();
    URL.revokeObjectURL(blobUrl);
  }
}

/**
 * Stream-encode a list of PCM chunks as an MP3 file.
 */
export function encodeMp3Stream(
  chunks: Float32Array[],
  sampleRate: number,
  silenceMs = 120,
  bitRate = 128,
  onProgress?: (idx: number, total: number) => void,
): ReadableStream<Uint8Array> {
  const blobUrl = URL.createObjectURL(new Blob([buildMp3WorkerSrc(self.location.origin)], { type: 'application/javascript' }));
  const worker = new Worker(blobUrl);

  return new ReadableStream({
    start(controller) {
      worker.onmessage = (e) => {
        if (e.data.type === 'progress') {
          onProgress?.(e.data.index, e.data.total);
        } else if (e.data.type === 'chunk') {
          controller.enqueue(new Uint8Array(e.data.data));
        } else if (e.data.type === 'done') {
          controller.close();
          worker.terminate();
          URL.revokeObjectURL(blobUrl);
        }
      };
      worker.onerror = (err) => {
        controller.error(err);
        worker.terminate();
        URL.revokeObjectURL(blobUrl);
      };
      // MP3 encoding in our worker is currently serial but runs on its own
      // thread. We could further parallelize it but for mono voice at 24kHz
      // it's usually fast enough.
      worker.postMessage({ chunks, sampleRate, bitRate, silenceMs });
    },
    cancel() {
      worker.terminate();
      URL.revokeObjectURL(blobUrl);
    }
  });
}

/**
 * Trigger a browser download of a stream as `filename`.
 * Uses File System Access API (WritableStream) where available for true
 * streaming, or falls back to collecting chunks into a Blob for older browsers.
 */
interface SaveFilePickerCapableWindow extends Window {
  showSaveFilePicker(options?: {
    suggestedName?: string;
    types?: Array<{ description: string; accept: Record<string, string[]> }>;
  }): Promise<{
    createWritable(): Promise<WritableStream<Uint8Array>>;
  }>;
}

export async function streamDownload(
  filename: string,
  stream: ReadableStream<Uint8Array>
): Promise<void> {
  // If File System Access API is available and we are in a secure context
  if ('showSaveFilePicker' in window && window.isSecureContext) {
    try {
      const handle = await (window as unknown as SaveFilePickerCapableWindow).showSaveFilePicker({
        suggestedName: filename,
        types: [{
          description: 'Audio File',
          accept: { [filename.endsWith('.mp3') ? 'audio/mpeg' : 'audio/wav']: [filename.slice(filename.lastIndexOf('.'))] },
        }],
      });
      const writable = await handle.createWritable();
      await stream.pipeTo(writable);
      return;
    } catch (e) {
      if ((e as Error).name === 'AbortError') return;
      console.warn('[stream] showSaveFilePicker failed, falling back to Blob', e);
    }
  }

  // Fallback: collect stream into a single blob.
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  const blob = new Blob(chunks as BlobPart[], { type: filename.endsWith('.mp3') ? 'audio/mpeg' : 'audio/wav' });
  downloadBlob(blob, filename);
}


/**
 * Trigger a browser download of `blob` as `filename` and clean up the
 * temporary object URL on the next tick. Works uniformly in Chrome,
 * Firefox, Safari desktop, and (inside the gesture) iOS Safari.
 */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  // Revoke on a short delay rather than next tick: iOS Safari in particular
  // can abort the download if the blob URL is revoked before the save
  // dialog / Files-app handoff has grabbed a reference. 1500 ms is
  // comfortably longer than any browser needs but short enough that
  // multi-export flows don't accumulate blob URLs.
  setTimeout(() => {
    a.remove();
    URL.revokeObjectURL(url);
  }, 1500);
}

/** Sanitize a PDF or EPUB filename into a safe filesystem stem. */
export function filenameFromPdfName(pdfName: string, suffix = '.wav'): string {
  const stem = pdfName
    .replace(/\.(pdf|epub)$/i, '')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120) || 'audio';
  return stem + suffix;
}
