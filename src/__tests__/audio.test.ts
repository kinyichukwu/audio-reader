/**
 * src/__tests__/audio.test.ts
 *
 * Test suite for pure functions in src/audio.ts.
 *
 * Deliberately avoids anything that spawns Web Workers
 * (encodeWavFromChunks, encodeWavStream, encodeMp3Stream, encodeMp3FromChunks).
 *
 * Covered:
 *  - concatPcm: silence math, clamping, concatenation
 *  - encodeWav: RIFF header layout, Blob type, Blob size
 *  - filenameFromPdfName: suffix stripping, illegal-char replacement,
 *    whitespace trimming, length truncation, empty-string fallback
 */

import { describe, it, expect } from 'vitest';
import { concatPcm, encodeWav, encodeWavFromInt16, filenameFromPdfName } from '../audio';

/* ------------------------------------------------------------------ */
/* concatPcm                                                             */
/* ------------------------------------------------------------------ */

describe('concatPcm', () => {
  /* 1. Single chunk, no silence — output equals input */
  it('single chunk with silenceMs=0 returns identical output', () => {
    const chunk = new Float32Array([0.1, 0.2, 0.3, 0.4]);
    const result = concatPcm([chunk], 24000, 0);

    expect(result).toHaveLength(chunk.length);
    expect(Array.from(result)).toEqual(Array.from(chunk));
  });

  /* 2. Two chunks with silenceMs=0 — output is exact concatenation */
  it('two chunks with silenceMs=0 produces exact concatenation', () => {
    const a = new Float32Array([1, 2, 3]);
    const b = new Float32Array([4, 5, 6]);
    const result = concatPcm([a, b], 24000, 0);

    expect(result).toHaveLength(6);
    expect(Array.from(result)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  /* 3. Two chunks with silence — correct total length and zeroed gap */
  it('inserts correctly-sized zeroed silence between two chunks', () => {
    const sampleRate = 24000;
    const silenceMs = 100;
    const expectedSilenceSamples = Math.round((silenceMs / 1000) * sampleRate); // 2400

    const a = new Float32Array([0.5, 0.5]); // length 2
    const b = new Float32Array([0.3, 0.3]); // length 2
    const result = concatPcm([a, b], sampleRate, silenceMs);

    expect(result).toHaveLength(2 + expectedSilenceSamples + 2);

    // First chunk values
    expect(result[0]).toBeCloseTo(0.5);
    expect(result[1]).toBeCloseTo(0.5);

    // Silence region (indices 2 through 2+silenceSamples-1) must be all zeros
    for (let i = 2; i < 2 + expectedSilenceSamples; i++) {
      expect(result[i]).toBe(0);
    }

    // Second chunk values follow immediately after silence
    expect(result[2 + expectedSilenceSamples]).toBeCloseTo(0.3);
    expect(result[2 + expectedSilenceSamples + 1]).toBeCloseTo(0.3);
  });

  /* 4. Negative silenceMs is clamped to 0 (no silence inserted) */
  it('negative silenceMs is clamped to zero silence', () => {
    const a = new Float32Array([1, 2]);
    const b = new Float32Array([3, 4]);
    const result = concatPcm([a, b], 24000, -500);

    // With 0 silence: total length = 2 + 2 = 4
    expect(result).toHaveLength(4);
    expect(Array.from(result)).toEqual([1, 2, 3, 4]);
  });
});

/* ------------------------------------------------------------------ */
/* encodeWav                                                              */
/* ------------------------------------------------------------------ */

describe('encodeWav', () => {
  /* 5. Returns a Blob with type 'audio/wav' */
  it('returns a Blob with type audio/wav', () => {
    const samples = new Float32Array(100);
    const blob = encodeWav(samples, 24000);

    expect(blob).toBeInstanceOf(Blob);
    expect(blob.type).toBe('audio/wav');
  });

  /* 6. Blob size = 44 (header) + samples.length × 2 (16-bit) */
  it('Blob size equals 44-byte header plus 2 bytes per sample', async () => {
    const sampleCount = 256;
    const samples = new Float32Array(sampleCount);
    const blob = encodeWav(samples, 24000);

    expect(blob.size).toBe(44 + sampleCount * 2);
  });

  /* 7. First 4 bytes are 'R', 'I', 'F', 'F' */
  it('first four bytes spell RIFF', async () => {
    const samples = new Float32Array(10);
    const blob = encodeWav(samples, 24000);

    const buf = await blob.arrayBuffer();
    const bytes = new Uint8Array(buf);

    expect(bytes[0]).toBe('R'.charCodeAt(0));
    expect(bytes[1]).toBe('I'.charCodeAt(0));
    expect(bytes[2]).toBe('F'.charCodeAt(0));
    expect(bytes[3]).toBe('F'.charCodeAt(0));
  });

  /* 8. Bytes at offset 8–11 spell 'W', 'A', 'V', 'E' */
  it('bytes 8-11 spell WAVE', async () => {
    const samples = new Float32Array(10);
    const blob = encodeWav(samples, 24000);

    const buf = await blob.arrayBuffer();
    const bytes = new Uint8Array(buf);

    expect(bytes[8]).toBe('W'.charCodeAt(0));
    expect(bytes[9]).toBe('A'.charCodeAt(0));
    expect(bytes[10]).toBe('V'.charCodeAt(0));
    expect(bytes[11]).toBe('E'.charCodeAt(0));
  });
});

/* ------------------------------------------------------------------ */
/* encodeWavFromInt16                                                    */
/* ------------------------------------------------------------------ */

describe('encodeWavFromInt16', () => {
  it('wraps raw Int16 LE bytes in a valid 44-byte RIFF/WAVE header without resampling', async () => {
    const pcm = new Int16Array([0, 16384, -16384, 32767, -32768]);
    const rawBytes = new Uint8Array(pcm.buffer);
    const blob = encodeWavFromInt16(rawBytes, 24000);

    expect(blob.type).toBe('audio/wav');
    expect(blob.size).toBe(44 + rawBytes.byteLength);

    const view = new DataView(await blob.arrayBuffer());
    expect(String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3))).toBe('RIFF');
    expect(view.getUint32(4, true)).toBe(36 + rawBytes.byteLength);
    expect(String.fromCharCode(view.getUint8(8), view.getUint8(9), view.getUint8(10), view.getUint8(11))).toBe('WAVE');
    expect(view.getUint32(24, true)).toBe(24000);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getUint32(40, true)).toBe(rawBytes.byteLength);
    expect(view.getInt16(44 + 2, true)).toBe(16384);
    expect(view.getInt16(44 + 4, true)).toBe(-16384);
    expect(view.getInt16(44 + 8, true)).toBe(-32768);
  });
});

/* ------------------------------------------------------------------ */
/* filenameFromPdfName                                                   */
/* ------------------------------------------------------------------ */

describe('filenameFromPdfName', () => {
  /* 9. .pdf suffix stripped and .wav appended */
  it('strips .pdf suffix and appends .wav', () => {
    expect(filenameFromPdfName('my-book.pdf')).toBe('my-book.wav');
  });

  /* 10. Illegal filesystem chars replaced with _ */
  it('replaces illegal chars with underscores', () => {
    const result = filenameFromPdfName('file/with\\all:illegal*chars?"<>|.pdf');
    expect(result).not.toMatch(/[\\/:*?"<>|]/);
    expect(result.endsWith('.wav')).toBe(true);
  });

  /* 11. Leading/trailing whitespace trimmed */
  it('trims leading and trailing whitespace from the stem', () => {
    const result = filenameFromPdfName('  spaced out  .pdf');
    expect(result).toBe('spaced out.wav');
  });

  /* 12. Name longer than 120 chars is truncated */
  it('truncates stems longer than 120 characters', () => {
    const longName = 'a'.repeat(200) + '.pdf';
    const result = filenameFromPdfName(longName);
    // Stem portion (before .wav) should be at most 120 chars
    const stem = result.slice(0, result.lastIndexOf('.wav'));
    expect(stem.length).toBeLessThanOrEqual(120);
    expect(result.endsWith('.wav')).toBe(true);
  });

  /* 13. Empty string after sanitisation falls back to 'audio.wav' */
  it('falls back to audio.wav when sanitised stem is empty', () => {
    // A name that is only illegal characters and .pdf — after stripping pdf
    // and replacing chars, stem becomes all underscores which trim won't
    // remove (trim only removes whitespace). So use a whitespace-only stem.
    const result = filenameFromPdfName('   .pdf');
    expect(result).toBe('audio.wav');
  });
});
