/**
 * src/__tests__/export.test.ts
 *
 * Tests for exportDocumentAudio's mid-stream error salvage behaviour:
 *  - a stream that fails after yielding chunks resolves with partial audio
 *  - a stream that fails before yielding anything rejects
 *  - a stream that completes normally resolves with partial=false
 *
 * Strategy (mirrors tts-backend.test.ts): vi.mock '../tts' so
 * TTSEngine.getInstance() hands back a controllable fake engine, and
 * vi.mock '../audio' so no Web Workers are spawned by encodeWavFromChunks.
 */

import { beforeEach, describe, it, expect, vi } from 'vitest';

vi.mock('../tts', () => {
  const engine = {
    getStatus: vi.fn().mockReturnValue('ready'),
    getCurrentVoiceId: vi.fn().mockReturnValue('af_heart'),
    stream: vi.fn(),
  };
  return {
    TTSEngine: { getInstance: () => engine },
    normalizeVoiceId: (v: string) => v,
    KOKORO_SAMPLE_RATE: 24000,
  };
});

vi.mock('../audio', () => ({
  encodeWavFromChunks: vi
    .fn()
    .mockResolvedValue(new Blob([new Uint8Array(1024)], { type: 'audio/wav' })),
  filenameFromPdfName: vi.fn().mockReturnValue('doc.wav'),
  downloadBlob: vi.fn(),
}));

import { TTSEngine } from '../tts';
import { exportDocumentAudio } from '../export';

const engine = TTSEngine.getInstance() as unknown as {
  getStatus: ReturnType<typeof vi.fn>;
  getCurrentVoiceId: ReturnType<typeof vi.fn>;
  stream: ReturnType<typeof vi.fn>;
};

const chunk = (n: number) => ({ pcm: new Float32Array(n), sentence: 'text' });

const baseOpts = {
  textChunks: ['First sentence.', 'Second sentence.', 'Third sentence.'],
  pdfName: 'doc.pdf',
};

beforeEach(() => {
  vi.clearAllMocks();
  engine.getStatus.mockReturnValue('ready');
  engine.getCurrentVoiceId.mockReturnValue('af_heart');
});

describe('exportDocumentAudio mid-stream error handling', () => {
  /* 1. Stream yields 2 chunks then throws → resolve with partial audio */
  it('salvages partial audio when the stream throws after yielding chunks', async () => {
    engine.stream.mockReturnValue(
      (async function* () {
        yield chunk(240);
        yield chunk(240);
        throw new Error('backend died mid-synthesis');
      })(),
    );

    const result = await exportDocumentAudio(baseOpts);

    expect(result.partial).toBe(true);
    expect(result.cancelled).toBe(false);
    expect(result.error).toBe('backend died mid-synthesis');
    expect(result.blob).toBeInstanceOf(Blob);
    expect(result.blob.size).toBeGreaterThan(0);
  });

  /* 2. Stream throws before yielding anything → reject */
  it('rejects when the stream throws with zero chunks collected', async () => {
    engine.stream.mockReturnValue(
      (async function* () {
        throw new Error('immediate failure');
        // eslint-disable-next-line no-unreachable
        yield chunk(1);
      })(),
    );

    await expect(exportDocumentAudio(baseOpts)).rejects.toThrow(
      'immediate failure',
    );
  });

  /* 3. Happy path → partial=false, cancelled=false */
  it('resolves with partial=false and cancelled=false on a clean run', async () => {
    engine.stream.mockReturnValue(
      (async function* () {
        yield chunk(240);
        yield chunk(240);
        yield chunk(240);
      })(),
    );

    const result = await exportDocumentAudio(baseOpts);

    expect(result.partial).toBe(false);
    expect(result.cancelled).toBe(false);
    expect(result.error).toBeUndefined();
    expect(result.blob.size).toBeGreaterThan(0);
  });
});
