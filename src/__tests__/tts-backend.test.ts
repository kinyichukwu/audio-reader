/**
 * src/__tests__/tts-backend.test.ts
 *
 * Tests for TTSEngine backend-mode switching (auto vs. browser).
 *
 * Strategy:
 *  - vi.mock() for kokoro-js and @huggingface/transformers prevents real
 *    ONNX/model loading in jsdom.
 *  - vi.resetModules() in beforeEach gives each test a fresh module so the
 *    module-level serverHealthPromise is also cleared between tests.
 *  - fetch is stubbed globally per test to simulate the /api/health probe.
 *  - The singleton is reset via (TTSEngine as any)._instance = null in
 *    beforeEach (already a fresh module, but belt-and-suspenders).
 */

import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';

/* ------------------------------------------------------------------ */
/* Module-level mocks (hoisted by Vitest)                               */
/* ------------------------------------------------------------------ */

vi.mock('kokoro-js', () => {
  const fakeTTS = {
    generate: vi.fn().mockResolvedValue({ toBlob: () => new Blob() }),
    stream: vi.fn().mockReturnValue((async function* () {})()),
  };
  return {
    KokoroTTS: {
      from_pretrained: vi.fn().mockResolvedValue(fakeTTS),
    },
    env: {
      wasmPaths: '',
    },
  };
});

vi.mock('@huggingface/transformers', () => ({
  env: {
    remoteHost: '',
    remotePathTemplate: '',
    useBrowserCache: false,
    allowLocalModels: false,
  },
}));

vi.mock('../audio', () => ({
  encodeWav: vi.fn().mockReturnValue(new Blob()),
  encodeWavBlob: vi.fn().mockReturnValue(new Blob()),
  encodeWavFromInt16: vi.fn().mockReturnValue(new Blob(['int16-wav'], { type: 'audio/wav' })),
}));

/* ------------------------------------------------------------------ */
/* Typed module reference (re-imported fresh each test)                 */
/* ------------------------------------------------------------------ */

type TTSModule = typeof import('../tts');
let ttsModule: TTSModule;
let kokoroFactoryCalls = 0;
let transformersFactoryCalls = 0;
let mockFakeTTS: {
  generate: ReturnType<typeof vi.fn>;
  stream: ReturnType<typeof vi.fn>;
};

/* ------------------------------------------------------------------ */
/* Health response factories                                             */
/* ------------------------------------------------------------------ */

function makeHealthOk(): Response {
  return new Response(
    JSON.stringify({ ready: true, voices: [], sampleRate: 24000, dtype: 'q8' }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

/* ------------------------------------------------------------------ */
/* Setup / teardown                                                      */
/* ------------------------------------------------------------------ */

beforeEach(async () => {
  // Fresh module registry so serverHealthPromise is reset
  vi.resetModules();
  kokoroFactoryCalls = 0;
  transformersFactoryCalls = 0;

  mockFakeTTS = {
    generate: vi.fn().mockResolvedValue({ toBlob: () => new Blob() }),
    stream: vi.fn().mockReturnValue((async function* () {})()),
  };

  // Re-apply mocks after reset (doMock is not hoisted, applied before import)
  vi.doMock('kokoro-js', () => {
    kokoroFactoryCalls += 1;
    return {
      TextSplitterStream: class {
        push = vi.fn();
        flush = vi.fn();
        close = vi.fn();
      },
      KokoroTTS: {
        from_pretrained: vi.fn().mockResolvedValue(mockFakeTTS),
      },
      env: {
        wasmPaths: '',
      },
    };
  });

  vi.doMock('@huggingface/transformers', () => {
    transformersFactoryCalls += 1;
    return {
      env: {
        remoteHost: '',
        remotePathTemplate: '',
        useBrowserCache: false,
        allowLocalModels: false,
      },
    };
  });

  vi.doMock('../audio', () => ({
    encodeWav: vi.fn().mockReturnValue(new Blob()),
    encodeWavBlob: vi.fn().mockReturnValue(new Blob()),
    encodeWavFromInt16: vi.fn().mockReturnValue(new Blob(['int16-wav'], { type: 'audio/wav' })),
  }));

  // Default fetch stub: server unavailable (so tests that need availability
  // can override, while others get browser fallback automatically)
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network error')));

  // Dynamic import with fresh modules
  ttsModule = (await import('../tts')) as TTSModule;

  // Belt-and-suspenders: clear any lingering singleton
  ttsModule.TTSEngine.getInstance().reset();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

/* ------------------------------------------------------------------ */
/* Tests                                                                 */
/* ------------------------------------------------------------------ */

describe('TTSEngine backend mode', () => {

  /* 1. getMode() defaults to 'auto' */
  it("getMode() defaults to 'auto' on a fresh instance", () => {
    const engine = ttsModule.TTSEngine.getInstance();
    expect(engine.getMode()).toBe('auto');
  });

  /* 2. setMode('browser') is reflected by getMode() */
  it("setMode('browser') is reflected by getMode()", () => {
    const engine = ttsModule.TTSEngine.getInstance();
    engine.setMode('browser');
    expect(engine.getMode()).toBe('browser');
  });

  /* 3. In 'auto' mode, when server probe succeeds → server-backed */
  it("in 'auto' mode, successful health probe → isServerBacked() true, status 'ready'", async () => {
    // Override fetch to return a healthy server response
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(makeHealthOk()));

    const engine = ttsModule.TTSEngine.getInstance();
    expect(engine.getMode()).toBe('auto');

    await engine.loadModel();

    expect(engine.isServerBacked()).toBe(true);
    expect(engine.getStatus()).toBe('ready');
  });

  /* 4. In 'browser' mode, server probe is skipped */
  it("in 'browser' mode, fetch is NOT called for /api/health and isServerBacked() is false", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('should not be called'));
    vi.stubGlobal('fetch', fetchMock);

    const engine = ttsModule.TTSEngine.getInstance();
    engine.setMode('browser');

    await engine.loadModel();

    // fetch should never have been called for /api/health
    const healthCalls = fetchMock.mock.calls.filter(
      ([url]) => typeof url === 'string' && url.includes('/api/health'),
    );
    expect(healthCalls).toHaveLength(0);

    // Browser path was taken — no server backing
    expect(engine.isServerBacked()).toBe(false);
  });

  /* 5. reset() returns engine to 'idle' */
  it("reset() after a successful loadModel() brings status back to 'idle' and isServerBacked() to false", async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(makeHealthOk()));

    const engine = ttsModule.TTSEngine.getInstance();
    await engine.loadModel();

    expect(engine.getStatus()).toBe('ready');
    expect(engine.isServerBacked()).toBe(true);

    engine.reset();

    // After reset(), _instance is cleared. Get a fresh reference from getInstance().
    const fresh = ttsModule.TTSEngine.getInstance();
    expect(fresh.getStatus()).toBe('idle');
    expect(fresh.isServerBacked()).toBe(false);
  });

  /* 6. Switching mode via setMode() + reset() changes backend */
  it("setMode('browser') + reset() after server-backed load → next loadModel() is browser-backed", async () => {
    // First load: server available
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(makeHealthOk()));

    const engine = ttsModule.TTSEngine.getInstance();
    await engine.loadModel();
    expect(engine.isServerBacked()).toBe(true);

    // Switch to browser mode and reset
    engine.setMode('browser');
    engine.reset();

    // After reset(), _instance is null. Get fresh instance.
    const fresh = ttsModule.TTSEngine.getInstance();
    // setMode was on the old engine; fresh instance starts in 'auto'.
    // So explicitly set 'browser' on the fresh instance too.
    fresh.setMode('browser');

    // fetch should not be called for health; browser fallback used instead
    const fetchMock = vi.fn().mockRejectedValue(new Error('should not reach server'));
    vi.stubGlobal('fetch', fetchMock);

    await fresh.loadModel();

    const healthCalls = fetchMock.mock.calls.filter(
      ([url]) => typeof url === 'string' && url.includes('/api/health'),
    );
    expect(healthCalls).toHaveLength(0);
    expect(fresh.isServerBacked()).toBe(false);
    expect(fresh.getStatus()).toBe('ready');
  });

  /* 7. HTML SPA fallback on /api/health (e.g. Vercel rewrite) falls back cleanly to browser */
  it('treats 200 text/html SPA fallback on /api/health as no server and falls back to browser', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response('<!doctype html><html></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const engine = ttsModule.TTSEngine.getInstance();
    await engine.loadModel();

    expect(fetchMock.mock.calls[0][0]).toBe('/api/health');
    expect(engine.isServerBacked()).toBe(false);
    expect(engine.getStatus()).toBe('ready');
  });

  /* 8. Lazy dynamic import: kokoro-js & transformers are NOT imported until browser fallback */
  it('defers importing kokoro-js and @huggingface/transformers until browser fallback triggers', async () => {
    // Importing src/tts.ts itself must not load browser ML deps
    expect(kokoroFactoryCalls).toBe(0);
    expect(transformersFactoryCalls).toBe(0);

    // Server-backed loadModel must also NOT import browser ML deps
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(makeHealthOk()));
    const engine = ttsModule.TTSEngine.getInstance();
    await engine.loadModel();

    expect(engine.isServerBacked()).toBe(true);
    expect(kokoroFactoryCalls).toBe(0);
    expect(transformersFactoryCalls).toBe(0);

    // Browser fallback triggers dynamic import once
    engine.reset();
    const browserEngine = ttsModule.TTSEngine.getInstance();
    browserEngine.setMode('browser');
    await browserEngine.loadModel();

    expect(kokoroFactoryCalls).toBe(1);
    expect(transformersFactoryCalls).toBe(1);
  });

  /* 9. Speed parameter forwarded to tts.generate and tts.stream in browser mode */
  it('forwards clamped speed to kokoro tts.generate and tts.stream in browser mode', async () => {
    const engine = ttsModule.TTSEngine.getInstance();
    engine.setMode('browser');
    await engine.loadModel('af_heart');

    await engine.generate('Hello fast world.', 'am_michael', 1.75);
    expect(mockFakeTTS.generate).toHaveBeenCalledWith('Hello fast world.', {
      voice: 'am_michael',
      speed: 1.75,
    });

    // Clamping check (> 2.5 -> 2.5, < 0.5 -> 0.5)
    await engine.generate('Too fast.', 'af_heart', 4.0);
    expect(mockFakeTTS.generate).toHaveBeenLastCalledWith('Too fast.', {
      voice: 'af_heart',
      speed: 2.5,
    });

    for await (const _chunk of engine.stream('Stream test.', 'bf_emma', undefined, 0.25)) {
      // drain
    }
    const input = mockFakeTTS.stream.mock.calls[0][0];
    expect(input.push).toHaveBeenCalledWith('Stream test.');
    expect(input.close).toHaveBeenCalledOnce();
    expect(mockFakeTTS.stream).toHaveBeenCalledWith(input, {
      voice: 'bf_emma',
      speed: 0.5,
    });
  });

  /* 10. Speed parameter forwarded to /api/generate and /api/stream in server mode */
  it('forwards speed to POST /api/generate and POST /api/stream in server mode', async () => {
    const streamBytes = new Uint8Array(4);
    new DataView(streamBytes.buffer).setUint32(0, 24000, false);

    const fetchMock = vi.fn().mockImplementation(async (url: unknown) => {
      const u = String(url);
      if (u === '/api/health') return makeHealthOk();
      if (u === '/api/generate') {
        return new Response(new Float32Array([0, 0.1]).buffer, {
          status: 200,
          headers: { 'X-Sample-Rate': '24000' },
        });
      }
      if (u === '/api/stream') {
        return new Response(streamBytes, { status: 200 });
      }
      throw new Error(`Unexpected URL: ${u}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const engine = ttsModule.TTSEngine.getInstance();
    await engine.loadModel('af_heart');

    await engine.generate('Server speed test.', 'af_bella', 1.5);
    const genCall = fetchMock.mock.calls.find(([url]) => url === '/api/generate');
    expect(genCall).toBeDefined();
    expect(JSON.parse(String((genCall![1] as RequestInit).body))).toEqual({
      text: 'Server speed test.',
      voice: 'af_bella',
      speed: 1.5,
      format: 'int16',
    });

    for await (const _chunk of engine.stream('Server stream.', 'bm_fable', undefined, 2.0)) {
      // drain
    }
    const streamCall = fetchMock.mock.calls.find(([url]) => url === '/api/stream');
    expect(streamCall).toBeDefined();
    expect(JSON.parse(String((streamCall![1] as RequestInit).body))).toEqual({
      text: 'Server stream.',
      voice: 'bm_fable',
      speed: 2,
    });
  });

  /* 11. WebAudioPlayer keeps AudioBufferSourceNode playbackRate pinned to 1 */
  it('WebAudioPlayer keeps AudioBufferSourceNode playbackRate at 1 even when setRate() is called', async () => {
    const createdSources: Array<{
      buffer: AudioBuffer | null;
      playbackRate: { value: number };
      onended: (() => void) | null;
      connect: ReturnType<typeof vi.fn>;
      start: ReturnType<typeof vi.fn>;
      stop: ReturnType<typeof vi.fn>;
      disconnect: ReturnType<typeof vi.fn>;
    }> = [];

    class FakeAudioContext {
      state = 'running';
      currentTime = 0;
      destination = {};
      createGain() {
        return { gain: { value: 1 }, connect: vi.fn() };
      }
      createBufferSource() {
        const src = {
          buffer: null,
          playbackRate: { value: 1 },
          onended: null,
          connect: vi.fn(),
          start: vi.fn(),
          stop: vi.fn(),
          disconnect: vi.fn(),
        };
        createdSources.push(src);
        return src;
      }
      resume() {
        return Promise.resolve();
      }
    }

    vi.stubGlobal('AudioContext', FakeAudioContext);
    const { WebAudioPlayer } = await import('../player');
    const player = new WebAudioPlayer();
    player.setRate(1.75);
    expect(player.getRate()).toBe(1);

    const fakeBuffer = { duration: 1.2 } as AudioBuffer;
    await player.play(fakeBuffer);
    expect(createdSources).toHaveLength(1);
    expect(createdSources[0].playbackRate.value).toBe(1);
  });

  /* 12. Server /api/generate uses Int16 fast path when X-PCM-Format: int16 */
  it('uses encodeWavFromInt16 when server responds with X-PCM-Format: int16', async () => {
    const audioMod = await import('../audio');
    const pcmInt16 = new Int16Array([0, 1234, -1234]);
    const fetchMock = vi.fn().mockImplementation(async (url: unknown) => {
      if (String(url).includes('/api/health')) return makeHealthOk();
      return new Response(pcmInt16.buffer, {
        status: 200,
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Sample-Rate': '24000',
          'X-PCM-Format': 'int16',
        },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const engine = ttsModule.TTSEngine.getInstance();
    await engine.loadModel();
    const blob = await engine.generate('Hello int16', 'af_heart', 1.25);

    expect(blob).toBeInstanceOf(Blob);
    const generateCall = fetchMock.mock.calls.find(([u]) => String(u).includes('/api/generate'));
    expect(JSON.parse((generateCall![1] as RequestInit).body as string)).toEqual({
      text: 'Hello int16',
      voice: 'af_heart',
      speed: 1.25,
      format: 'int16',
    });
    expect(audioMod.encodeWavFromInt16).toHaveBeenCalledTimes(1);
    expect(audioMod.encodeWav).not.toHaveBeenCalled();
  });

  /* 13. Server /api/generate falls back to Float32 when header is absent */
  it('falls back to Float32 encodeWav when server omits X-PCM-Format header', async () => {
    const audioMod = await import('../audio');
    const pcmF32 = new Float32Array([0, 0.25, -0.25]);
    const fetchMock = vi.fn().mockImplementation(async (url: unknown) => {
      if (String(url).includes('/api/health')) return makeHealthOk();
      return new Response(pcmF32.buffer, {
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream', 'X-Sample-Rate': '24000' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const engine = ttsModule.TTSEngine.getInstance();
    await engine.loadModel();
    await engine.generate('Hello float32', 'af_heart', 1);

    expect(audioMod.encodeWav).toHaveBeenCalledTimes(1);
    expect(audioMod.encodeWavFromInt16).not.toHaveBeenCalled();
  });

  /* 14. O(N) chunk-queue parseStreamFrames handles multi-chunk split frames */
  it('parses /api/stream frames split across arbitrary chunk boundaries', async () => {
    const enc = new TextEncoder();
    const sent = enc.encode('Split frame.');
    const pcm = new Float32Array([0.25, -0.5, 0.75]);
    const pcmBytes = new Uint8Array(pcm.buffer);

    const frame = new Uint8Array(4 + 4 + sent.byteLength + 4 + pcmBytes.byteLength);
    const dv = new DataView(frame.buffer);
    let p = 0;
    dv.setUint32(p, 24000, false); p += 4;
    dv.setUint32(p, sent.byteLength, false); p += 4;
    frame.set(sent, p); p += sent.byteLength;
    dv.setUint32(p, pcmBytes.byteLength, false); p += 4;
    frame.set(pcmBytes, p);

    // Emit 3 bytes at a time so every header and payload straddles boundaries.
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < frame.byteLength; i += 3) {
          controller.enqueue(frame.slice(i, Math.min(i + 3, frame.byteLength)));
        }
        controller.close();
      },
    });

    const fetchMock = vi.fn().mockImplementation(async (url: unknown) => {
      if (String(url).includes('/api/health')) return makeHealthOk();
      return new Response(stream, { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const engine = ttsModule.TTSEngine.getInstance();
    await engine.loadModel();
    const out: Array<{ pcm: Float32Array; sampleRate: number; sentence: string }> = [];
    for await (const chunk of engine.stream('Split frame.', 'af_heart', undefined, 1)) {
      out.push(chunk);
    }

    expect(out).toHaveLength(1);
    expect(out[0].sampleRate).toBe(24000);
    expect(out[0].sentence).toBe('Split frame.');
    expect(Array.from(out[0].pcm)).toEqual([0.25, -0.5, 0.75]);
  });
});

it('falls back to WASM if the GPU adapter fails to initialize', async () => {
  vi.stubGlobal('navigator', { gpu: {} });
  const { KokoroTTS } = await import('kokoro-js');
  const factory = vi.mocked(KokoroTTS.from_pretrained);
  factory.mockRejectedValueOnce(new Error('No WebGPU adapter'));
  const engine = ttsModule.TTSEngine.getInstance();
  engine.setMode('browser');
  await engine.loadModel('af_heart');
  expect(factory.mock.calls.map(call => call[1]?.device)).toEqual(['webgpu', 'wasm']);
  expect(engine.getStatus()).toBe('ready');
});
