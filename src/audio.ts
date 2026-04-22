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
