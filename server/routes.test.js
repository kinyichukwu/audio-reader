// @vitest-environment node
import express from 'express';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import os from 'node:os';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { createAnnotationsRouter } from './annotations-router.js';
import { float32ToInt16Buffer, int16BufferToFloat32 } from './fast-tts.js';
import { createIngestRouter } from './ingest-router.js';
import { createJobsService } from './jobs-service.js';
import { createPodcastRouter } from './podcast-router.js';
import { createStore } from './store.js';

let tmpDir;
let store;
let server;
let baseUrl;

function listenApp(app) {
  return new Promise((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      resolve({ srv, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function closeServer(srv) {
  return new Promise((resolve) => {
    if (!srv) return resolve();
    srv.close(() => resolve());
  });
}

beforeEach(async () => {
  tmpDir = await mkdtemp(join(os.tmpdir(), 'ar-routes-test-'));
  store = createStore(tmpDir);
  await store.init();
});

afterEach(async () => {
  await closeServer(server);
  server = null;
  await rm(tmpDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('server Express routes integration', () => {
  it('GET /api/podcast.xml returns valid RSS 2.0 XML for done jobs with inline enclosure & XML escaping', async () => {
    const mockPool = {
      isKokoroReady: () => true,
      submit: vi.fn(),
    };
    const jobsService = createJobsService({
      pool: mockPool,
      store,
      getCapabilities: () => ({ fastTts: false, ffmpeg: false, ffmpegPath: null, macVoices: [] }),
      fastWorkers: 2,
      jobChunkChars: 500,
    });

    const jobDir = await store.ensureJobDir('job-pod-1');
    const chunkPath = join(jobDir, 'chunk-00000.pcm');
    // 48000 bytes = 24000 int16 samples = 1.0s at 24kHz
    await writeFile(chunkPath, Buffer.alloc(48000, 1));
    await store.saveJobMeta({
      id: 'job-pod-1',
      dir: jobDir,
      engine: 'kokoro',
      voice: 'af_heart',
      title: 'Tom & Jerry <Vol 1>.epub',
      pdfName: 'Tom & Jerry.epub',
      sentences: ['Hello.'],
      state: ['done'],
      errors: [null],
      completed: 1,
      failed: 0,
      totalAudioSec: 1.0,
      sampleRate: 24000,
      status: 'done',
      createdAt: 2000,
      finishedAt: 3000,
      chunks: [{ path: chunkPath, format: 'pcm', dataOffset: 0, dataBytes: 48000, sampleRate: 24000 }],
      mp3Path: null,
    });

    const pendingDir = await store.ensureJobDir('job-pod-pending');
    await store.saveJobMeta({
      id: 'job-pod-pending',
      dir: pendingDir,
      engine: 'kokoro',
      voice: 'af_heart',
      title: 'Unfinished Book',
      pdfName: 'Unfinished.pdf',
      sentences: ['Wait.'],
      state: ['pending'],
      errors: [null],
      completed: 0,
      failed: 0,
      totalAudioSec: 0,
      sampleRate: 24000,
      status: 'running',
      createdAt: 4000,
      finishedAt: null,
      chunks: [null],
      mp3Path: null,
    });

    await jobsService.restoreFromDisk();

    const app = express();
    app.use(
      '/api/podcast.xml',
      createPodcastRouter({
        jobsService,
        getCapabilities: () => ({ fastTts: false, ffmpeg: false }),
      }),
    );

    const started = await listenApp(app);
    server = started.srv;
    baseUrl = started.url;

    const res = await fetch(`${baseUrl}/api/podcast.xml`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/rss+xml');

    const xml = await res.text();
    expect(xml).toContain('<rss version="2.0"');
    expect(xml).toContain('<title>Tom &amp; Jerry &lt;Vol 1&gt;</title>');
    expect(xml).toContain(
      `url="${baseUrl}/api/jobs/job-pod-1/download?format=wav&amp;inline=1"`,
    );
    expect(xml).toContain('length="48044" type="audio/wav"');
    expect(xml).toContain('<itunes:duration>1</itunes:duration>');
    expect(xml).not.toContain('Unfinished Book');
  });

  it('POST /api/ingest-url extracts readable articles and blocks SSRF IPs & invalid protocols', async () => {
    const fetchFn = vi.fn().mockImplementation(async () => {
      const html = `
        <!doctype html>
        <html>
          <head><title>Ignored Site Title</title></head>
          <body>
            <nav>Menu Home About</nav>
            <article>
              <h1>Clean Article Title</h1>
              <p>This is the first substantive paragraph of the article with plenty of readable text for Readability to extract cleanly.</p>
              <p>This is the second substantive paragraph discussing software testing and local audio synthesis without distractions.</p>
            </article>
          </body>
        </html>
      `;
      return new Response(html, {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
    });

    const lookupFn = vi.fn().mockImplementation(async (hostname) => {
      if (hostname === 'private-dns.example') {
        return [{ address: '10.0.0.5', family: 4 }];
      }
      if (hostname === 'mapped-v6.example') {
        return [{ address: '::ffff:192.168.1.10', family: 6 }];
      }
      return [{ address: '93.184.216.34', family: 4 }];
    });

    const app = express();
    app.use(express.json());
    app.use('/api/ingest-url', createIngestRouter({ fetchFn, lookupFn }));

    const started = await listenApp(app);
    server = started.srv;
    baseUrl = started.url;

    // 1. Happy path public URL
    const okRes = await fetch(`${baseUrl}/api/ingest-url`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/story' }),
    });
    expect(okRes.status).toBe(200);
    const okBody = await okRes.json();
    expect(okBody.url).toBe('https://example.com/story');
    expect(okBody.paragraphs.join(' ')).toContain('first substantive paragraph');
    expect(fetchFn).toHaveBeenCalledTimes(1);

    // 2. Non-http(s) protocol rejected with 400
    const protoRes = await fetch(`${baseUrl}/api/ingest-url`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'file:///etc/passwd' }),
    });
    expect(protoRes.status).toBe(400);

    // 3. SSRF literal loopback / cloud metadata / DNS private IPs / SIIT IPv4-translated IPv6 rejected with 403
    for (const ssrfUrl of [
      'http://127.0.0.1:8080/secret',
      'http://169.254.169.254/latest/meta-data',
      'http://[::ffff:0:127.0.0.1]/',
      'http://private-dns.example/internal',
      'https://mapped-v6.example/admin',
    ]) {
      const blockedRes = await fetch(`${baseUrl}/api/ingest-url`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: ssrfUrl }),
      });
      expect(blockedRes.status).toBe(403);
    }
    // Blocked requests never invoked fetchFn
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('/api/annotations/:docId supports PUT, GET, DELETE with tombstones and validation', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/annotations', createAnnotationsRouter(store));

    const started = await listenApp(app);
    server = started.srv;
    baseUrl = started.url;

    const putRes = await fetch(`${baseUrl}/api/annotations/doc-1/ann-1`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sentenceIndex: 4,
        kind: 'note',
        note: 'Key detail',
        sentenceText: 'Sentence five.',
      }),
    });
    expect(putRes.status).toBe(200);
    const saved = await putRes.json();
    expect(saved.id).toBe('ann-1');
    expect(saved.docId).toBe('doc-1');

    const getRes = await fetch(`${baseUrl}/api/annotations/doc-1`);
    expect(getRes.status).toBe(200);
    const getBody = await getRes.json();
    expect(getBody.annotations).toHaveLength(1);
    expect(getBody.deletedIds).toEqual([]);

    const delRes = await fetch(`${baseUrl}/api/annotations/doc-1/ann-1`, { method: 'DELETE' });
    expect(delRes.status).toBe(200);

    const afterDel = await (await fetch(`${baseUrl}/api/annotations/doc-1`)).json();
    expect(afterDel.annotations).toEqual([]);
    expect(afterDel.deletedIds).toEqual(['ann-1']);

    const badRes = await fetch(`${baseUrl}/api/annotations/doc-1/ann-2`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'invalid-kind', sentenceIndex: 0 }),
    });
    expect(badRes.status).toBe(400);
  });

  it('POST /api/jobs/:id/resume skips existing chunks on disk and GET /api/jobs/:id/download?inline=1 serves HTTP Range 206 & HEAD', async () => {
    const submitCalls = [];
    const mockPool = {
      isKokoroReady: () => true,
      submit: vi.fn().mockImplementation(async (text, voice, opts) => {
        submitCalls.push({ text, voice, opts });
        return {
          pcm: new Float32Array(2400).fill(0.25),
          sampleRate: 24000,
        };
      }),
    };

    const jobsService = createJobsService({
      pool: mockPool,
      store,
      getCapabilities: () => ({ fastTts: false, ffmpeg: false, ffmpegPath: null, macVoices: [] }),
      fastWorkers: 2,
      jobChunkChars: 500,
    });

    // Seed an interrupted job with chunk 0 already on disk, chunk 1 pending
    const jobDir = await store.ensureJobDir('job-resume-1');
    const chunk0Buf = Buffer.alloc(4800);
    for (let i = 0; i < 2400; i++) {
      chunk0Buf.writeInt16LE(1000, i * 2);
    }
    await writeFile(join(jobDir, 'chunk-00000.pcm'), chunk0Buf);
    await store.saveJobMeta({
      id: 'job-resume-1',
      dir: jobDir,
      engine: 'kokoro',
      voice: 'af_heart',
      speed: 1.25,
      title: 'Resume Book',
      pdfName: 'Resume Book.pdf',
      sentences: ['Already rendered sentence.', 'Remaining sentence.'],
      state: ['done', 'pending'],
      errors: [null, null],
      completed: 1,
      failed: 0,
      totalAudioSec: 0.1,
      sampleRate: 24000,
      status: 'running',
      createdAt: 1000,
      finishedAt: null,
      chunks: [null, null],
      mp3Path: null,
    });

    await jobsService.restoreFromDisk();
    const restored = jobsService.jobs.get('job-resume-1');
    expect(restored.status).toBe('interrupted');
    expect(restored.completed).toBe(1);

    const app = express();
    app.use(express.json());
    app.use('/api/jobs', jobsService.router);

    const started = await listenApp(app);
    server = started.srv;
    baseUrl = started.url;

    // Resume interrupted job
    const resumeRes = await fetch(`${baseUrl}/api/jobs/job-resume-1/resume`, {
      method: 'POST',
    });
    expect(resumeRes.status).toBe(200);
    const resumeBody = await resumeRes.json();
    expect(resumeBody.completed).toBe(1);

    // Wait briefly for the remaining chunk promise to settle
    await new Promise((r) => setTimeout(r, 50));

    // Only chunk 1 ("Remaining sentence.") should have been submitted
    expect(submitCalls).toHaveLength(1);
    expect(submitCalls[0].text).toBe('Remaining sentence.');
    expect(submitCalls[0].opts.speed).toBe(1.25);

    const detailRes = await fetch(`${baseUrl}/api/jobs/job-resume-1`);
    const detail = await detailRes.json();
    expect(detail.status).toBe('done');
    expect(detail.completed).toBe(2);

    // HEAD request on download?inline=1
    const headRes = await fetch(
      `${baseUrl}/api/jobs/job-resume-1/download?format=wav&inline=1&silenceMs=0`,
      { method: 'HEAD' },
    );
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get('accept-ranges')).toBe('bytes');
    expect(headRes.headers.get('content-type')).toBe('audio/wav');
    expect(headRes.headers.get('content-disposition')).toContain('inline;');
    const totalLength = Number(headRes.headers.get('content-length'));
    // 44-byte WAV header + 4800 bytes (chunk 0) + 4800 bytes (chunk 1) = 9644
    expect(totalLength).toBe(9644);
    expect((await headRes.arrayBuffer()).byteLength).toBe(0);

    // Range 206 for RIFF header (bytes 0-43)
    const rangeHeaderRes = await fetch(
      `${baseUrl}/api/jobs/job-resume-1/download?format=wav&inline=1&silenceMs=0`,
      { headers: { Range: 'bytes=0-43' } },
    );
    expect(rangeHeaderRes.status).toBe(206);
    expect(rangeHeaderRes.headers.get('content-range')).toBe(`bytes 0-43/${totalLength}`);
    const headerSlice = Buffer.from(await rangeHeaderRes.arrayBuffer());
    expect(headerSlice.byteLength).toBe(44);
    expect(headerSlice.toString('ascii', 0, 4)).toBe('RIFF');
    expect(headerSlice.toString('ascii', 8, 12)).toBe('WAVE');

    // Range 206 across PCM payload (bytes 44-63)
    const rangePcmRes = await fetch(
      `${baseUrl}/api/jobs/job-resume-1/download?format=wav&inline=1&silenceMs=0`,
      { headers: { Range: 'bytes=44-63' } },
    );
    expect(rangePcmRes.status).toBe(206);
    expect(rangePcmRes.headers.get('content-range')).toBe(`bytes 44-63/${totalLength}`);
    const pcmSlice = Buffer.from(await rangePcmRes.arrayBuffer());
    expect(pcmSlice.byteLength).toBe(20);
    expect(pcmSlice.readInt16LE(0)).toBe(1000);

    // Out-of-bounds Range -> 416
    const badRangeRes = await fetch(
      `${baseUrl}/api/jobs/job-resume-1/download?format=wav&inline=1&silenceMs=0`,
      { headers: { Range: `bytes=${totalLength + 10}-${totalLength + 20}` } },
    );
    expect(badRangeRes.status).toBe(416);
    expect(badRangeRes.headers.get('content-range')).toBe(`bytes */${totalLength}`);
  });

  it('fast-tts float32ToInt16Buffer and int16BufferToFloat32 round-trip accurately with clamping', () => {
    const input = new Float32Array([-1.5, -1, -0.5, 0, 0.5, 1, 1.5]);
    const int16Buf = float32ToInt16Buffer(input);
    expect(int16Buf.byteLength).toBe(input.length * 2);

    const restored = int16BufferToFloat32(int16Buf);
    expect(restored[0]).toBeCloseTo(-1, 3);
    expect(restored[1]).toBeCloseTo(-1, 3);
    expect(restored[2]).toBeCloseTo(-0.5, 3);
    expect(restored[3]).toBeCloseTo(0, 3);
    expect(restored[4]).toBeCloseTo(0.5, 3);
    expect(restored[5]).toBeCloseTo(1, 3);
    expect(restored[6]).toBeCloseTo(1, 3);

    // Unaligned slice fallback path
    const padded = Buffer.alloc(int16Buf.byteLength + 1);
    int16Buf.copy(padded, 1);
    const unaligned = padded.subarray(1);
    expect(Array.from(int16BufferToFloat32(unaligned))).toEqual(Array.from(restored));
  });

  it('GET /api/podcast.xml does not hang on a slow/pending mp3Promise', async () => {
    const jobsService = createJobsService({
      pool: { isKokoroReady: () => true, submit: vi.fn() },
      store,
      getCapabilities: () => ({ fastTts: false, ffmpeg: true, ffmpegPath: '/usr/bin/ffmpeg', macVoices: [] }),
      fastWorkers: 2,
      jobChunkChars: 500,
    });
    jobsService.jobs.set('job-slow-mp3', {
      id: 'job-slow-mp3',
      engine: 'kokoro',
      voice: 'af_heart',
      title: 'Long Encoding Book',
      status: 'done',
      completed: 10,
      totalAudioSec: 100,
      createdAt: 1000,
      finishedAt: 2000,
      chunks: [],
      mp3Path: null,
      // Never resolves — RSS must return promptly using the 150ms race timeout.
      mp3Promise: new Promise(() => {}),
    });

    const app = express();
    app.use(
      '/api/podcast.xml',
      createPodcastRouter({
        jobsService,
        getCapabilities: () => ({ fastTts: false, ffmpeg: true }),
      }),
    );
    const started = await listenApp(app);
    server = started.srv;
    baseUrl = started.url;

    const t0 = Date.now();
    const res = await fetch(`${baseUrl}/api/podcast.xml`);
    const elapsedMs = Date.now() - t0;

    expect(res.status).toBe(200);
    expect(elapsedMs).toBeLessThan(1000);
    const xml = await res.text();
    expect(xml).toContain('Long Encoding Book');
    expect(xml).toContain('format=mp3&amp;inline=1');
  });
});
