// @vitest-environment node
import { execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildWavHeader, createMp3Encoder, packFastChunks, parseWavDataRange, resolveMacVoice } from './fast-tts.js';
import { createJobsService } from './jobs-service.js';
import { assembleM4b, chapterTimeline, decodeCover, packAudiobook } from './m4b.js';
import { createStore } from './store.js';
import { packJobChunks } from './text.js';

const toolsInstalled = ['ffmpeg', 'ffprobe'].every((bin) => spawnSync(bin, ['-version']).status === 0);
const cover = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aGUAAAAASUVORK5CYII=';

describe('book structure', () => {
  it('recognizes language-qualified macOS voices and keeps quality preferences', () => {
    const voices = [
      { name: 'Karen', locale: 'en_AU' },
      { name: 'Daniel (English (UK))', locale: 'en_GB' },
      { name: 'Samantha (English (US))', locale: 'en_US' },
    ];
    expect(resolveMacVoice('af_heart', voices)).toBe('Samantha (English (US))');
    expect(resolveMacVoice('bm_fable', voices)).toBe('Daniel (English (UK))');
    voices.push({ name: 'Samantha (Enhanced)', locale: 'en_US' });
    expect(resolveMacVoice('af_heart', voices)).toBe('Samantha (Enhanced)');
  });

  for (const pack of [packJobChunks, packFastChunks]) {
    it(pack.name + ' preserves chapter boundaries missing punctuation and validates offsets', () => {
      const result = packAudiobook('Preface   A short title  Content.', [
        { startOffset: 25, title: 'Main\ntext' },
        { startOffset: 10, title: 'Heading' },
        { startOffset: 10, title: 'Repeated' },
        { startOffset: 13, title: 'Mid-word' },
        { startOffset: -1, title: 'Before' },
      ], pack);
      expect(result.sentences).toEqual(['Preface', 'A short title', 'Content.']);
      expect(result.chapterStarts).toEqual([
        { title: 'Opening', chunkIndex: 0 },
        { title: 'Heading', chunkIndex: 1 },
        { title: 'Main text', chunkIndex: 2 },
      ]);
    });
  }

  it('bounds even the first sentence without dropping text or breaking Unicode pairs', () => {
    const words = 'A heading without punctuation '.repeat(80).trim();
    const chunks = packJobChunks([words], 80);
    expect(chunks.join(' ')).toBe(words);
    expect(chunks.every((s) => s.length <= 80)).toBe(true);
    const unbroken = 'A🦋'.repeat(2000);
    const parts = packJobChunks([unbroken], 79);
    expect(parts.join('')).toBe(unbroken);
    expect(parts.every((s) => s.length <= 79 && !/[\uD800-\uDBFF]$/.test(s))).toBe(true);
    expect(packFastChunks([unbroken]).every((s) => s.length <= 4500)).toBe(true);
  });

  it('bases late chapter times on sample counts with no per-chunk rounding error', () => {
    const job = {
      status: 'done',
      chunks: Array(1001).fill({ dataBytes: 4802, sampleRate: 24000 }),
      chapterStarts: [{ chunkIndex: 0, title: 'One' }, { chunkIndex: 1000, title: 'Two' }],
    };
    expect(chapterTimeline(job)).toEqual([
      { title: 'One', startMs: 0, endMs: 250042 },
      { title: 'Two', startMs: 250042, endMs: 250142 },
    ]);
    expect(chapterTimeline(job, [{ chunkIndex: 355, samples: 1200 }])[1].startMs).toBe(250092);
    expect(chapterTimeline({ ...job, failed: 1 })).toEqual([]);
  });

  it('accepts only bounded JPEG/PNG data, ignoring URLs and unsupported covers', () => {
    expect(decodeCover(cover)?.type).toBe('png');
    for (const input of ['file:///book', 'https://example.org/a.png', cover.replace('png', 'jpeg'),
      'data:image/svg+xml;base64,AA==', 'data:image/jpeg;base64,' + 'A'.repeat(1500000)]) {
      expect(decodeCover(input)).toBeNull();
    }
  });
});

function probe(file) {
  return JSON.parse(execFileSync('ffprobe', [
    '-v', 'error', '-of', 'json', '-show_format', '-show_streams', '-show_chapters', file,
  ], { encoding: 'utf8' }));
}

describe('M4B server exports', () => {
  let root, store, server;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'ar-m4b-test-'));
    store = createStore(root);
    await store.init();
  });
  afterEach(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    server = null;
    await rm(root, { recursive: true, force: true });
  });

  function service(ffmpeg, submit) {
    return createJobsService({
      pool: { isKokoroReady: () => true, submit: submit ?? (async () => ({
        pcm: new Float32Array(24000).fill(0.12), sampleRate: 24000,
      })) },
      getCapabilities: () => ({ ffmpeg, ffmpegPath: ffmpeg ? 'ffmpeg' : null }),
      store,
      fastWorkers: 2,
      jobChunkChars: 420,
    });
  }

  async function listen(jobs) {
    const app = express();
    app.use(express.json());
    app.use('/api/jobs', jobs.router);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return 'http://127.0.0.1:' + server.address().port + '/api/jobs';
  }

  it('refuses incomplete jobs or missing ffmpeg instead of serving WAV with an M4B name', async () => {
    const jobs = service(false);
    const url = await listen(jobs);
    jobs.jobs.set('test', { status: 'done', failed: 1, chunks: [null], completed: 0, sentences: ['Hello.'] });
    const download = url + '/test/download?format=m4b';
    expect((await fetch(download)).status).toBe(409);
    Object.assign(jobs.jobs.get('test'), { failed: 0, completed: 1 });
    expect((await fetch(download)).status).toBe(503);
  });

  it.skipIf(!toolsInstalled)('packs chapters, encodes once for concurrent requests and restores the file after restart', async () => {
    const jobs = service(true);
    const url = await listen(jobs);
    const title = 'Légende #1 華.epub';
    const names = ['First; #1 = A', 'Middle', 'End'];
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title, cover, text: 'One Two Three',
        chapters: names.map((name, i) => ({ title: name, startOffset: i * 4 })),
      }),
    });
    const { jobId, m4bAvailable, sentences } = await response.json();
    expect(m4bAvailable).toBe(true);
    expect(sentences).toEqual(['One', 'Two', 'Three']);
    const job = jobs.jobs.get(jobId);
    await vi.waitFor(() => expect(job.status).toBe('done'));
    const base = url + '/' + jobId;
    const download = base + '/download?format=m4b';
    const warm = await fetch(base + '/m4b', { method: 'POST' });
    expect(warm.status).toBe(202);
    expect((await warm.json()).progress).toBeLessThan(1);
    const samePromise = job.m4bPromise;
    const [head, range] = await Promise.all([
      fetch(download, { method: 'HEAD' }),
      fetch(download, { headers: { Range: 'bytes=0-11' } }),
    ]);
    expect(head.status).toBe(200);
    expect(head.headers.get('content-disposition')).toContain('.m4b');
    expect(head.headers.get('content-type')).toBe('audio/mp4');
    expect(range.status).toBe(206);
    expect(Buffer.from(await range.arrayBuffer()).toString('ascii', 4, 8)).toBe('ftyp');
    expect(job.m4bPromise).toBe(samePromise);
    const ready = await fetch(base + '/m4b', { method: 'POST' });
    expect(ready.status).toBe(200);
    expect(await ready.json()).toEqual({ progress: 1 });
    const media = probe(job.m4bPath);
    expect(media.format.tags.title).toBe('Légende #1 華');
    expect(media.streams.some((s) => s.codec_name === 'aac')).toBe(true);
    expect(media.streams.some((s) => s.disposition.attached_pic === 1)).toBe(true);
    expect(media.chapters.map((c) => c.tags.title)).toEqual(names);
    expect(media.chapters.map((c) => Number(c.start_time))).toEqual([0, 1.15, 2.3]);
    expect(Number(media.format.duration)).toBeCloseTo(3.3, 2);
    await job.mp3Promise;
    const detail = await (await fetch(base)).json();
    expect(detail.chapters[2]).toEqual({ title: 'End', startMs: 2300, endMs: 3300 });
    expect(detail.hasM4b).toBe(true);
    const other = service(false);
    await other.restoreFromDisk();
    const restored = other.jobs.get(jobId);
    expect(restored.m4bPath).toBe(job.m4bPath);
    expect(restored.coverType).toBe('png');
    expect(restored.chapters).toEqual(detail.chapters);
    expect(await readdir(job.dir)).not.toContain('chapters.ffmeta');

    // Legacy jobs lacking raw PCM remain exportable from the cached MP3.
    await unlink(job.m4bPath);
    const legacyPath = await assembleM4b({ ...job, coverType: null, chunks: [null, null, null] }, 'ffmpeg');
    expect(probe(legacyPath).chapters.map((c) => c.tags.title)).toEqual(names);
  }, 15000);

  it.skipIf(!toolsInstalled)('encodes the macOS engine WAV payloads without treating headers as samples', async () => {
    const file = join(root, 'chunk-00000.wav');
    await writeFile(file, Buffer.concat([buildWavHeader(24000, 24000), Buffer.alloc(24000)]));
    const chunk = { path: file, ...(await parseWavDataRange(file)) };
    const path = await assembleM4b({
      dir: root, title: 'Fast audio', status: 'done', chunks: [chunk, chunk], totalAudioSec: 1,
      chapterStarts: [{ title: 'One', chunkIndex: 0 }, { title: 'Two', chunkIndex: 1 }],
    }, 'ffmpeg');
    const media = probe(path);
    expect(Number(media.chapters[1].start_time)).toBe(0.65);
    expect(Number(media.format.duration)).toBeCloseTo(1.15, 2);
    expect(media.streams.some((s) => s.disposition.attached_pic)).toBe(false);
  });

  it.skipIf(!toolsInstalled)('starts early, discards failed slices and rebuilds a partial MP3 on resume', async () => {
    const parts = Array.from({ length: 32 }, (_, i) => 'Line ' + i + '.');
    const text = parts.join(' ');
    let failLast;
    const jobs = service(true, async (phrase) => {
      if (phrase === parts.at(-1)) return new Promise((_, reject) => { failLast = reject; });
      return { pcm: new Float32Array(2400).fill(0.12), sampleRate: 24000 };
    });
    const url = await listen(jobs);
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text,
        chapters: parts.map((title) => ({ title, startOffset: text.indexOf(title) })),
      }),
    });
    const { jobId } = await response.json();
    const job = jobs.jobs.get(jobId);
    await vi.waitFor(async () => {
      expect(job.completed).toBe(31);
      const dir = (await readdir(job.dir)).find((file) => file.startsWith('_mp3-'));
      expect(dir).toBeTruthy();
      expect(await readdir(join(job.dir, dir))).toContain('part-0.mp3');
    }, { timeout: 3000 });
    expect(job.status).toBe('running');
    failLast(new Error('missing audio'));
    await vi.waitFor(() => expect(job.failed).toBe(1));
    const partial = await job.mp3Promise;
    const partialBytes = Number(probe(partial).format.size);
    expect((await fetch(url + '/' + jobId + '/m4b', { method: 'POST' })).status).toBe(409);
    const orphan = join(job.dir, '_mp3-abcdef');
    await mkdir(orphan);
    await writeFile(join(orphan, 'part-0.mp3'), 'stale output');
    const resumed = service(true);
    await resumed.restoreFromDisk();
    expect(await readdir(job.dir)).not.toContain('_mp3-abcdef');
    const restarted = resumed.jobs.get(jobId);
    await resumed.resumeJob(jobId);
    await vi.waitFor(() => expect(restarted.completed).toBe(32));
    const full = await restarted.mp3Promise;
    expect(Number(probe(full).format.size)).toBeGreaterThan(partialBytes);
    // Compare decoded sample count against the adjusted playback timeline.
    const decoded = execFileSync('ffmpeg', ['-v', 'error', '-i', full, '-f', 's16le', 'pipe:1']);
    const last = restarted.mp3Chapters.at(-1);
    expect(last.startMs).toBeGreaterThan(restarted.chapters.at(-1).startMs);
    expect(last.endMs).toBe(Math.round(decoded.length / 48));
    expect((await readdir(job.dir)).some((file) => file.startsWith('_mp3-'))).toBe(false);
  }, 15000);

  it.skipIf(!toolsInstalled)('cancels an in-flight encoder and rejects truncated PCM without publishing partial audio', async () => {
    const dir = await store.ensureJobDir('cancelled');
    const file = join(dir, 'chunk-00000.pcm');
    const audio = { path: file, dataBytes: 48000, sampleRate: 24000 };
    const options = {
      jobDir: dir, ffmpegPath: 'ffmpeg', outMp3Path: join(dir, 'output.mp3'),
      chunks: Array(32).fill(audio), progressive: true,
    };
    await writeFile(file, Buffer.alloc(48000));
    const cancelled = createMp3Encoder(options);
    await cancelled.cancel();
    expect(await readdir(dir)).toEqual(['chunk-00000.pcm']);
    await writeFile(file, Buffer.alloc(2000));
    const truncated = createMp3Encoder({ ...options, progressive: false, chunks: [audio] });
    await expect(truncated.finish()).rejects.toThrow();
    await expect(assembleM4b({ dir, chunks: [audio], status: 'done' }, 'ffmpeg')).rejects.toThrow();
    expect(await readdir(dir)).toEqual(['chunk-00000.pcm']);
  });
});
