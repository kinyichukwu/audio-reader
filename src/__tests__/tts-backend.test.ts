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
}));

/* ------------------------------------------------------------------ */
/* Typed module reference (re-imported fresh each test)                 */
/* ------------------------------------------------------------------ */

type TTSModule = typeof import('../tts');
let ttsModule: TTSModule;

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

  // Re-apply mocks after reset (doMock is not hoisted, applied before import)
  vi.doMock('kokoro-js', () => {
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

  vi.doMock('@huggingface/transformers', () => ({
    env: {
      remoteHost: '',
      remotePathTemplate: '',
      useBrowserCache: false,
      allowLocalModels: false,
    },
  }));

  vi.doMock('../audio', () => ({
    encodeWav: vi.fn().mockReturnValue(new Blob()),
    encodeWavBlob: vi.fn().mockReturnValue(new Blob()),
  }));

  // Default fetch stub: server unavailable (so tests that need availability
  // can override, while others get browser fallback automatically)
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network error')));

  // Dynamic import with fresh modules
  ttsModule = (await import('../tts')) as TTSModule;

  // Belt-and-suspenders: clear any lingering singleton
  (ttsModule.TTSEngine as any)._instance = null;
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
});
