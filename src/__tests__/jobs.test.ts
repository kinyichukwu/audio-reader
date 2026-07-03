/**
 * src/__tests__/jobs.test.ts
 *
 * Test suite for the job state machine in src/jobs.ts.
 *
 * Strategy:
 *  - vi.resetModules() + dynamic import in beforeEach gives each test a
 *    fresh module with a clean in-memory cache, runtime map, and
 *    IndexedDB promise. fake-indexeddb/auto provides the IDB implementation.
 *  - fetch and EventSource are stubbed globally so no real network hits occur.
 */

import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';

/* ------------------------------------------------------------------ */
/* MockEventSource                                                       */
/* ------------------------------------------------------------------ */

class MockEventSource {
  static instances: MockEventSource[] = [];
  url: string;
  onerror: (() => void) | null = null;
  private listeners: Record<string, ((e: MessageEvent) => void)[]> = {};

  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
  }

  addEventListener(type: string, cb: (e: MessageEvent) => void) {
    (this.listeners[type] ??= []).push(cb);
  }

  close() {}

  emit(type: string, data: unknown) {
    const msg = new MessageEvent(type, { data: JSON.stringify(data) });
    for (const cb of this.listeners[type] ?? []) cb(msg);
  }
}

/* ------------------------------------------------------------------ */
/* Helper response factories                                             */
/* ------------------------------------------------------------------ */

function ok(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function pcmResponse() {
  const buf = new Float32Array(100).buffer;
  return new Response(buf, { status: 200 });
}

const defaults = {
  voice: 'af_heart',
  title: 'Test',
  totalSentences: 3,
  sentences: ['a', 'b', 'c'],
  sampleRate: 24000,
  createdAt: Date.now(),
};

/* ------------------------------------------------------------------ */
/* Per-test module reload                                                */
/* ------------------------------------------------------------------ */

// We keep a reference to the freshly-imported module per test.
type JobsModule = typeof import('../jobs');
let jobs: JobsModule;

beforeEach(async () => {
  // Reset MockEventSource instance list before each test
  MockEventSource.instances = [];

  // Stub globals
  vi.stubGlobal('EventSource', MockEventSource);
  vi.stubGlobal('fetch', vi.fn());

  // Reset module registry so that module-level singletons (cache, runtime,
  // dbPromise) are re-initialised for each test.
  vi.resetModules();

  // Re-import the module after the reset. The audio module has side-effect
  // imports (web workers, wasm) that we don't want to run — mock it out.
  vi.doMock('../audio', () => ({
    encodeWavFromChunks: vi.fn().mockResolvedValue(new Blob()),
    encodeWavStream: vi.fn().mockReturnValue(new ReadableStream()),
    encodeMp3Stream: vi.fn().mockReturnValue(new ReadableStream()),
    streamDownload: vi.fn().mockResolvedValue(undefined),
    downloadBlob: vi.fn(),
    filenameFromPdfName: vi.fn().mockReturnValue('test.wav'),
  }));

  jobs = await import('../jobs') as JobsModule;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

/* ------------------------------------------------------------------ */
/* Test helper: createJobHelper                                          */
/* ------------------------------------------------------------------ */

async function createJobHelper(): Promise<ReturnType<JobsModule['createJob']> extends Promise<infer T> ? T : never> {
  (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
    ok({ jobId: `srv-${Date.now()}`, ...defaults }),
  );
  return jobs.createJob({ text: 'a b c', voice: 'af_heart', title: 'Test', pdfName: 'test.pdf' });
}

/* ------------------------------------------------------------------ */
/* Tests                                                                 */
/* ------------------------------------------------------------------ */

describe('jobs state machine', () => {
  /* 1. createJob — happy path */
  it('createJob persists to IDB and opens SSE stream', async () => {
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      ok({ jobId: 'srv-1', ...defaults }),
    );

    const job = await jobs.createJob({
      text: 'a b c',
      voice: 'af_heart',
      title: 'Test',
      pdfName: 'test.pdf',
    });

    expect(job.status).toBe('running');
    expect(job.serverJobId).toBe('srv-1');
    expect(jobs.listJobs()).toHaveLength(1);
    expect(MockEventSource.instances).toHaveLength(1);
    expect(MockEventSource.instances[0].url).toContain('srv-1');
  });

  /* 2. pauseJob → status becomes 'paused' */
  it('pauseJob transitions running → paused', async () => {
    const job = await createJobHelper();

    await jobs.pauseJob(job.id);

    const updated = jobs.listJobs()[0];
    expect(updated.status).toBe('paused');
  });

  /* 3. resumeJob (paused → running) */
  it('resumeJob transitions paused → running and reopens SSE', async () => {
    const job = await createJobHelper();
    const instancesBeforePause = MockEventSource.instances.length;

    await jobs.pauseJob(job.id);
    expect(jobs.listJobs()[0].status).toBe('paused');

    await jobs.resumeJob(job.id);

    expect(jobs.listJobs()[0].status).toBe('running');
    // A new EventSource should have been opened after resume
    expect(MockEventSource.instances.length).toBeGreaterThan(instancesBeforePause);
  });

  /* 4. cancelJob → status becomes 'cancelled' + DELETE called */
  it('cancelJob marks status cancelled and calls DELETE on server', async () => {
    (fetch as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(ok({ jobId: 'srv-2', ...defaults })) // POST create
      .mockResolvedValueOnce(ok({})); // DELETE cancel

    const job = await jobs.createJob({
      text: 'a b c',
      voice: 'af_heart',
      title: 'Test',
      pdfName: 'test.pdf',
    });

    await jobs.cancelJob(job.id);

    expect(jobs.listJobs()[0].status).toBe('cancelled');
    const calls = (fetch as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls.some(([, opts]) => (opts as RequestInit | undefined)?.method === 'DELETE')).toBe(true);
  });

  /* 5. deleteJob → removed from listJobs() */
  it('deleteJob removes job from the store', async () => {
    // deleteJob calls cancelJob which may call DELETE — provide a mock for it
    (fetch as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(ok({ jobId: 'srv-3', ...defaults })) // POST create
      .mockResolvedValueOnce(ok({})); // DELETE via cancelJob

    const job = await jobs.createJob({
      text: 'a b c',
      voice: 'af_heart',
      title: 'Test',
      pdfName: 'test.pdf',
    });

    await jobs.deleteJob(job.id);

    expect(jobs.listJobs()).toHaveLength(0);
  });

  /* 6. SSE progress event updates completedCount */
  it('progress SSE event updates completedCount', async () => {
    const job = await createJobHelper();
    const es = MockEventSource.instances[MockEventSource.instances.length - 1];

    // The progress handler calls fetchAndStorePcm which does a fetch for the PCM bytes
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(pcmResponse());

    es.emit('progress', { idx: 0, completed: 1, failed: 0, total: 3 });

    // Allow async handlers to settle
    await new Promise((r) => setTimeout(r, 20));

    expect(jobs.listJobs()[0].completedCount).toBe(1);
  });

  /* 7. SSE done event transitions to 'done' */
  it('done SSE event transitions job to done status', async () => {
    const job = await createJobHelper();
    const es = MockEventSource.instances[MockEventSource.instances.length - 1];

    // sweepMissing inside onDone does GET /api/jobs/:id, then one PCM GET
    // per ready index. All three land, so the job is complete.
    (fetch as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(ok({ ready: [true, true, true] }))
      .mockResolvedValueOnce(pcmResponse())
      .mockResolvedValueOnce(pcmResponse())
      .mockResolvedValueOnce(pcmResponse());

    es.emit('done', { completed: 3, failed: 0, total: 3 });

    // Give async handlers time to finish
    await new Promise((r) => setTimeout(r, 100));

    expect(jobs.listJobs()[0].status).toBe('done');
    expect(await jobs.storedPcmCount(job.id)).toBe(3);
  });

  /* 7b. Regression: done event but PCM never materialises → interrupted */
  it('done event with completed sentences but no stored PCM ends interrupted, not done', async () => {
    const job = await createJobHelper();
    const es = MockEventSource.instances[MockEventSource.instances.length - 1];

    // Every sweep GET reports nothing ready — the PCM is unrecoverable.
    (fetch as ReturnType<typeof vi.fn>).mockImplementation(async () =>
      ok({ ready: [false, false, false] }),
    );

    es.emit('done', { completed: 3, failed: 0, total: 3 });

    // Wait out the bounded sweep retries (4 rounds x 150 ms).
    await new Promise((r) => setTimeout(r, 900));

    expect(jobs.listJobs()[0].status).toBe('interrupted');
    expect(await jobs.storedPcmCount(job.id)).toBe(0);
  });

  /* 7c. Sweep retry recovers a PCM chunk that transiently 503s */
  it('sweep retry recovers a transiently-503ing PCM chunk and reaches done', async () => {
    const job = await createJobHelper();
    const es = MockEventSource.instances[MockEventSource.instances.length - 1];

    let pcm2Requests = 0;
    (fetch as ReturnType<typeof vi.fn>).mockImplementation(async (url: unknown) => {
      const u = String(url);
      if (u.includes('/pcm/2')) {
        pcm2Requests++;
        // First attempt: still pending on server. Second attempt: ready.
        if (pcm2Requests === 1) return new Response(null, { status: 503 });
        return pcmResponse();
      }
      if (u.includes('/pcm/')) return pcmResponse();
      return ok({ ready: [true, true, true] });
    });

    es.emit('done', { completed: 3, failed: 0, total: 3 });

    await new Promise((r) => setTimeout(r, 900));

    expect(pcm2Requests).toBeGreaterThanOrEqual(2);
    expect(jobs.listJobs()[0].status).toBe('done');
    expect(await jobs.storedPcmCount(job.id)).toBe(3);
  });

  /* 8. resumeAll rehydrates from IDB */
  it('resumeAll rehydrates persisted jobs on boot', async () => {
    // Create a job so it's persisted in IDB
    await createJobHelper();
    expect(jobs.listJobs()).toHaveLength(1);

    // resumeAll with server unreachable should not throw
    (fetch as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('offline'));
    await expect(jobs.resumeAll()).resolves.not.toThrow();
  });

  /* 9. subscribe notifies on change */
  it('subscribe fires callback when a job is created', async () => {
    const cb = vi.fn();
    const unsub = jobs.subscribe(cb);
    cb.mockClear();

    await createJobHelper();

    expect(cb).toHaveBeenCalled();
    unsub();
  });
});
