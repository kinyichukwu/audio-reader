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
 * the "download and play locally" flow). If that turns out to be painful
 * for larger books, swap this for MP3 via lamejs (~70 KB WASM, 10× smaller
 * files) later — the stream() chunking already gives us the right shape.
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
  return new Blob(parts, { type: 'audio/wav' });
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

/** Sanitize a PDF name into a safe filesystem stem. */
export function filenameFromPdfName(pdfName: string, suffix = '.wav'): string {
  const stem = pdfName
    .replace(/\.pdf$/i, '')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120) || 'audio';
  return stem + suffix;
}
