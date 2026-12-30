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
import { IDBFactory } from 'fake-indexeddb';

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
  // Fresh IndexedDB per test so records persisted in earlier tests cannot
  // bleed into subsequent resumeAll() assertions.
  vi.stubGlobal('indexedDB', new IDBFactory());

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
    await createJobHelper();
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

  /* 10. serverDownload job skips per-chunk PCM fetches and completes immediately */
  it('serverDownload job skips per-chunk PCM fetches and transitions directly to done', async () => {
    const fetchMock = fetch as ReturnType<typeof vi.fn>;
    fetchMock.mockResolvedValueOnce(
      ok({
        jobId: 'srv-fast-1',
        engine: 'fast',
        serverDownload: true,
        ...defaults,
      }),
    );

    const job = await jobs.createJob({
      text: 'a b c',
      voice: 'af_heart',
      title: 'Fast Book',
      pdfName: 'book.pdf',
      engine: 'fast',
    });

    expect(job.serverDownload).toBe(true);
    expect(job.engine).toBe('fast');

    const es = MockEventSource.instances[MockEventSource.instances.length - 1];
    es.emit('progress', { idx: 0, completed: 1, failed: 0, total: 3, totalAudioSec: 45 });
    es.emit('done', { completed: 3, failed: 0, total: 3, totalAudioSec: 135 });

    await new Promise((r) => setTimeout(r, 30));

    // Only the initial POST /api/jobs should have been called — zero /pcm/ GETs!
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const updated = jobs.listJobs()[0];
    expect(updated.status).toBe('done');
    expect(updated.audioSeconds).toBe(135);
    expect(await jobs.storedPcmCount(job.id)).toBe(0);
  });

  /* 11. downloadJob on serverDownload job triggers direct server download */
  it('downloadJob on serverDownload job uses direct server download URL', async () => {
    const fetchMock = fetch as ReturnType<typeof vi.fn>;
    fetchMock
      .mockResolvedValueOnce(
        ok({
          jobId: 'srv-fast-2',
          engine: 'fast',
          serverDownload: true,
          ...defaults,
        }),
      )
      .mockResolvedValueOnce(ok({ jobId: 'srv-fast-2', status: 'done' }));

    const job = await jobs.createJob({
      text: 'a b c',
      voice: 'af_heart',
      title: 'Fast Book',
      pdfName: 'book.pdf',
      engine: 'fast',
    });

    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const progressCalls: number[] = [];
    await jobs.downloadJob(job.id, 'mp3', 150, (p) => progressCalls.push(p));

    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(progressCalls).toEqual([50, 100]);
    clickSpy.mockRestore();
  });

  /* 12. relative same-origin API URLs (no hardcoded localhost) */
  it('uses relative same-origin /api/jobs URLs so LAN & phone clients reach the host', async () => {
    const fetchMock = fetch as ReturnType<typeof vi.fn>;
    fetchMock.mockResolvedValueOnce(ok({ jobId: 'srv-rel-1', ...defaults }));

    await jobs.createJob({ text: 'a b c', voice: 'af_heart', title: 'Test', pdfName: 'test.pdf' });

    expect(fetchMock.mock.calls[0][0]).toBe('/api/jobs');
    expect(MockEventSource.instances[0].url).toBe('/api/jobs/srv-rel-1/events');
  });

  /* 13. resumeAll syncs jobs from the server (Mac → Phone) and reconciles status */
  it('resumeAll imports server jobs from other devices and updates local status', async () => {
    const fetchMock = fetch as ReturnType<typeof vi.fn>;
    fetchMock.mockResolvedValueOnce(
      ok({
        jobs: [
          {
            jobId: 'mac-done-1',
            engine: 'kokoro',
            serverDownload: true,
            hasMp3: true,
            title: 'Book From Mac',
            pdfName: 'Book From Mac.pdf',
            voice: 'af_heart',
            status: 'done',
            completed: 10,
            failed: 0,
            total: 10,
            totalAudioSec: 120,
            sampleRate: 24000,
            createdAt: 1000,
            finishedAt: 2000,
          },
          {
            jobId: 'mac-run-2',
            engine: 'fast',
            serverDownload: true,
            hasMp3: false,
            title: 'In Progress On Mac',
            pdfName: 'In Progress.pdf',
            voice: 'af_heart',
            status: 'running',
            completed: 3,
            failed: 0,
            total: 10,
            totalAudioSec: 30,
            sampleRate: 24000,
            createdAt: 3000,
            finishedAt: null,
          },
        ],
      }),
    );

    await jobs.resumeAll();

    const list = jobs.listJobs();
    expect(list).toHaveLength(2);
    expect(list[0].serverJobId).toBe('mac-run-2');
    expect(list[0].status).toBe('running');
    expect(list[1].serverJobId).toBe('mac-done-1');
    expect(list[1].status).toBe('done');
    expect(list[1].serverDownload).toBe(true);
    // Live SSE should have opened for the running server job, not the finished one.
    expect(MockEventSource.instances.map((es) => es.url)).toEqual(['/api/jobs/mac-run-2/events']);
  });

  /* 14. resumeAll ignores HTML SPA fallback responses (e.g. Vercel static deploy) */
  it('resumeAll ignores non-JSON HTML responses gracefully', async () => {
    await createJobHelper();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      new Response('<!doctype html><html></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      }),
    );

    await jobs.resumeAll();
    expect(jobs.listJobs()).toHaveLength(1);
    expect(jobs.listJobs()[0].status).toBe('running');
  });

  /* 15. deleteJob calls DELETE on server for completed jobs too */
  it('deleteJob removes completed server-persisted jobs on the server too', async () => {
    const fetchMock = fetch as ReturnType<typeof vi.fn>;
    fetchMock
      .mockResolvedValueOnce(
        ok({ jobId: 'srv-done-del', engine: 'kokoro', serverDownload: true, ...defaults }),
      )
      .mockResolvedValueOnce(ok({ ok: true }));

    const job = await jobs.createJob({
      text: 'a b c',
      voice: 'af_heart',
      title: 'Done Book',
      pdfName: 'done.pdf',
    });
    const es = MockEventSource.instances[MockEventSource.instances.length - 1];
    es.emit('done', { completed: 3, failed: 0, total: 3, totalAudioSec: 10 });
    await new Promise((r) => setTimeout(r, 20));
    expect(jobs.listJobs()[0].status).toBe('done');

    await jobs.deleteJob(job.id);

    expect(jobs.listJobs()).toHaveLength(0);
    expect(fetchMock).toHaveBeenLastCalledWith('/api/jobs/srv-done-del', { method: 'DELETE' });
  });

  /* 16. interrupted resume calls POST /api/jobs/:id/resume without discarding completedCount or IDB PCM */
  it('resumeJob on interrupted job calls POST /api/jobs/:id/resume and preserves completedCount & stored PCM', async () => {
    const fetchMock = fetch as ReturnType<typeof vi.fn>;
    fetchMock.mockResolvedValueOnce(ok({ jobId: 'srv-int-1', ...defaults }));

    const job = await jobs.createJob({
      text: 'a b c',
      voice: 'af_heart',
      title: 'Interrupted',
      pdfName: 'interrupted.pdf',
    });

    const es = MockEventSource.instances[MockEventSource.instances.length - 1];
    fetchMock.mockResolvedValueOnce(pcmResponse());
    es.emit('progress', { idx: 0, completed: 1, failed: 0, total: 3 });
    await new Promise((r) => setTimeout(r, 25));
    expect(await jobs.storedPcmCount(job.id)).toBe(1);

    // Simulate server losing active connection → probe returns 404 → marked interrupted
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }));
    es.onerror?.();
    await new Promise((r) => setTimeout(r, 25));
    expect(jobs.listJobs()[0].status).toBe('interrupted');

    // Now server comes back with POST /api/jobs/:id/resume returning 200
    fetchMock.mockResolvedValueOnce(
      ok({
        jobId: 'srv-int-1',
        status: 'running',
        completed: 1,
        failed: 0,
        total: 3,
        totalAudioSec: 2.5,
      }),
    );

    await jobs.resumeJob(job.id);

    expect(fetchMock).toHaveBeenLastCalledWith('/api/jobs/srv-int-1/resume', { method: 'POST' });
    const resumed = jobs.listJobs()[0];
    expect(resumed.status).toBe('running');
    expect(resumed.serverJobId).toBe('srv-int-1');
    expect(resumed.completedCount).toBe(1);
    expect(await jobs.storedPcmCount(job.id)).toBe(1);
  });

  /* 17. interrupted resume falls back to POST /api/jobs when /resume returns 404 */
  it('resumeJob on interrupted job falls back to POST /api/jobs restart when /resume returns 404', async () => {
    const fetchMock = fetch as ReturnType<typeof vi.fn>;
    fetchMock.mockResolvedValueOnce(ok({ jobId: 'srv-gone-1', ...defaults }));

    const job = await jobs.createJob({
      text: 'a b c',
      voice: 'af_heart',
      title: 'Gone Book',
      pdfName: 'gone.pdf',
      speed: 1.5,
    });

    const es = MockEventSource.instances[MockEventSource.instances.length - 1];
    fetchMock.mockResolvedValueOnce(pcmResponse());
    es.emit('progress', { idx: 0, completed: 1, failed: 0, total: 3 });
    await new Promise((r) => setTimeout(r, 25));
    expect(await jobs.storedPcmCount(job.id)).toBe(1);

    // Mark interrupted via onerror 404 probe
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }));
    es.onerror?.();
    await new Promise((r) => setTimeout(r, 25));
    expect(jobs.listJobs()[0].status).toBe('interrupted');

    // /resume returns 404 → falls back to POST /api/jobs
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'job not found' }), { status: 404 }))
      .mockResolvedValueOnce(ok({ jobId: 'srv-restarted-2', ...defaults }));

    await jobs.resumeJob(job.id);

    const updated = jobs.listJobs()[0];
    expect(updated.status).toBe('running');
    expect(updated.serverJobId).toBe('srv-restarted-2');
    expect(updated.completedCount).toBe(0);
    // Stale PCM from the lost server run should have been cleared on full restart
    expect(await jobs.storedPcmCount(job.id)).toBe(0);
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/jobs',
      expect.objectContaining({
        method: 'POST',
        body: expect.stringContaining('"speed":1.5'),
      }),
    );
  });

  /* 18. formatEta & computeJobEtaSeconds */
  it('formatEta formats seconds, minutes, and hours cleanly', () => {
    expect(jobs.formatEta(-1)).toBe('');
    expect(jobs.formatEta(42)).toBe('~42s left');
    expect(jobs.formatEta(125)).toBe('~3 min left');
    expect(jobs.formatEta(3665)).toBe('~1h 2m left');
    expect(jobs.formatEta(7199)).toBe('~2h 0m left');

    const eta = jobs.computeJobEtaSeconds(
      {
        id: 'j1',
        serverJobId: 's1',
        title: 'Test',
        voice: 'af_heart',
        sentences: ['a', 'b', 'c', 'd'],
        text: 'a b c d',
        sampleRate: 24000,
        totalSentences: 4,
        completedCount: 2,
        failedCount: 0,
        status: 'running',
        createdAt: 1000,
        finishedAt: null,
        pdfName: 'test.pdf',
      },
      11000,
    );
    expect(eta).toBe(10);
  });
});

describe('M4B export', () => {
  it('keeps the pronunciation-adjusted chapter offsets and cover through restart', async () => {
    const send = vi.mocked(fetch);
    const meta = {
      chapters: [{ title: 'Intro', startOffset: 0 }, { title: 'Two', startOffset: 8 }],
      cover: 'data:image/jpeg;base64,abc',
    };
    send.mockResolvedValueOnce(ok({ ...defaults, jobId: 'audio', serverDownload: true, m4bAvailable: true }));
    const job = await jobs.createJob({
      ...meta, text: 'sequel. Two.', voice: 'af_heart', title: 'Test', pdfName: 'test.epub',
      downloadFormat: 'm4b',
    });
    expect(JSON.parse(String(send.mock.calls[0][1]?.body))).toMatchObject(meta);
    expect(job.downloadFormat).toBe('m4b');
    send.mockResolvedValueOnce(ok({ jobs: [] }));
    await jobs.resumeAll();
    expect(jobs.getJobSnapshot(job.id)?.status).toBe('interrupted');
    send.mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(ok({ ...defaults, jobId: 'another', serverDownload: true, m4bAvailable: true }));
    await jobs.resumeJob(job.id);
    expect(JSON.parse(String(send.mock.calls[send.mock.calls.length - 1]?.[1]?.body))).toMatchObject(meta);
  });

  it('waits for the encoder, reports progress and issues just one download', async () => {
    const send = vi.mocked(fetch);
    send.mockResolvedValueOnce(ok({ jobs: [
      { ...defaults, jobId: 'm4b', total: 3, completed: 3, failed: 0, status: 'done', serverDownload: true, m4bAvailable: true },
    ] }));
    await jobs.resumeAll();
    const job = jobs.listJobs()[0];
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    send.mockResolvedValueOnce(new Response(JSON.stringify({ progress: 0.4 }), {
      status: 202, headers: { 'Content-Type': 'application/json' },
    })).mockResolvedValueOnce(ok({ progress: 1 }));
    try {
      const download = jobs.downloadJob(job.id, 'm4b');
      await jobs.downloadJob(job.id, 'm4b');
      await vi.waitFor(() => expect(jobs.getM4bProgress(job.id)).toBe(40));
      expect(click).not.toHaveBeenCalled();
      await download;
      expect(click).toHaveBeenCalledOnce();
      expect((click.mock.contexts[0] as HTMLAnchorElement).href).toContain('/api/jobs/m4b/download?format=m4b');
      expect(jobs.getM4bProgress(job.id)).toBeUndefined();
    } finally {
      click.mockRestore();
    }
  });

  it('refuses to offer browser-only PCM as an M4B download', async () => {
    const job = await createJobHelper();
    await expect(jobs.downloadJob(job.id, 'm4b')).rejects.toThrow('ffmpeg');
  });
});

it('retries only failed server sections and enables M4B when the job recovers', async () => {
  const send = vi.mocked(fetch);
  send.mockResolvedValueOnce(ok({ jobs: [
    { ...defaults, jobId: 'retry', total: 3, completed: 2, failed: 1, status: 'done', serverDownload: true, m4bAvailable: false },
  ] }));
  await jobs.resumeAll();
  const job = jobs.listJobs()[0];
  send.mockResolvedValueOnce(ok({ status: 'running', total: 3, completed: 2, m4bAvailable: true }));
  await jobs.resumeJob(job.id);
  expect(send).toHaveBeenLastCalledWith('/api/jobs/retry/resume', { method: 'POST' });
  expect(jobs.getJobSnapshot(job.id)).toMatchObject({
    completedCount: 2, failedCount: 0, m4bAvailable: true, status: 'running',
  });
});
