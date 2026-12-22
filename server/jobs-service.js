/**
 * server/jobs-service.js — Background whole-document TTS job lifecycle,
 * disk persistence, SSE broadcasting, and Express router (/api/jobs).
 */

import express from 'express';
import { createReadStream } from 'node:fs';
import { open, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  FAST_SAMPLE_RATE,
  assembleMp3WithFfmpeg,
  buildWavHeader,
  float32ToInt16Buffer,
  int16BufferToFloat32,
  packFastChunks,
  resolveMacVoice,
  synthesizeMacChunk,
} from './fast-tts.js';
import { packJobChunks, sanitizeDownloadStem, splitSentences } from './text.js';

function makeJobId() {
  const a = Math.floor(Math.random() * 0xffffffff).toString(36);
  const b = Math.floor(Math.random() * 0xffffffff).toString(36);
  const c = Date.now().toString(36);
  return `${c}-${a}${b}`;
}

function broadcast(job, event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of job.subscribers) {
    try {
      res.write(payload);
    } catch { /* dead listener cleaned up on 'close' */ }
  }
}

export function createJobsService({
  pool,
  store,
  getCapabilities,
  fastWorkers,
  jobChunkChars,
}) {
  const jobs = new Map();

  function ensureJobMp3(job, silenceMs = 150) {
    if (job.mp3Path) return Promise.resolve(job.mp3Path);
    if (job.mp3Promise) return job.mp3Promise;
    const capabilities = getCapabilities();
    if (!capabilities.ffmpeg) {
      return Promise.reject(new Error('ffmpeg is not installed'));
    }
    const readyChunks = job.chunks.filter(Boolean);
    if (!readyChunks.length) {
      return Promise.reject(new Error('No audio chunks available for this job.'));
    }
    const outMp3Path = join(job.dir, 'output.mp3');
    const sampleRate = readyChunks[0].sampleRate || job.sampleRate || FAST_SAMPLE_RATE;
    const t0 = Date.now();
    job.mp3Promise = assembleMp3WithFfmpeg({
      ffmpegPath: capabilities.ffmpegPath,
      jobDir: job.dir,
      chunks: readyChunks,
      sampleRate,
      silenceMs,
      bitRate: '96k',
      outMp3Path,
    })
      .then(async (p) => {
        console.log(
          `[server] job ${job.id} ffmpeg MP3 assembled in ${((Date.now() - t0) / 1000).toFixed(1)}s`,
        );
        job.mp3Path = p;
        if (!job.cancelled && jobs.has(job.id)) {
          await store.saveJobMeta(job).catch((err) => {
            console.warn(`[server] failed to persist mp3 metadata for ${job.id}:`, err.message);
          });
        }
        return p;
      })
      .catch((err) => {
        job.mp3Promise = null;
        throw err;
      });
    return job.mp3Promise;
  }

  function maybeFinishJob(job) {
    if (job.completed + job.failed !== job.sentences.length) return;
    job.status = job.failed > 0 && job.completed === 0 ? 'error' : 'done';
    job.finishedAt = Date.now();
    const elapsedSec = ((job.finishedAt - job.createdAt) / 1000).toFixed(1);
    console.log(
      `[server] job ${job.id} ${job.status} (${job.engine}) ` +
        `${job.completed}/${job.sentences.length} chunks, ` +
        `${job.totalAudioSec.toFixed(0)}s audio in ${elapsedSec}s`,
    );
    store.saveJobMeta(job).catch((err) => {
      console.warn(`[server] failed to save completed job ${job.id}:`, err.message);
    });
    broadcast(job, 'done', {
      completed: job.completed,
      failed: job.failed,
      total: job.sentences.length,
      totalAudioSec: job.totalAudioSec,
    });
    for (const res of job.subscribers) {
      try {
        res.end();
      } catch {}
    }
    job.subscribers.clear();

    const capabilities = getCapabilities();
    if (job.status === 'done' && capabilities.ffmpeg && job.completed > 0) {
      ensureJobMp3(job, 150).catch((err) => {
        console.warn(`[server] background MP3 assembly for ${job.id} failed:`, err.message);
      });
    }
  }

  function recordChunkFailure(job, idx, err) {
    if (job.cancelled) return;
    job.state[idx] = 'failed';
    job.errors[idx] = err?.message || String(err);
    job.failed += 1;
    broadcast(job, 'progress', {
      idx,
      completed: job.completed,
      failed: job.failed,
      total: job.sentences.length,
      error: job.errors[idx],
      totalAudioSec: job.totalAudioSec,
    });
    maybeFinishJob(job);
  }

  function dispatchKokoroJob(job) {
    for (let i = 0; i < job.sentences.length; i++) {
      const idx = i;
      const chunkPath = join(job.dir, `chunk-${String(idx).padStart(5, '0')}.pcm`);
      pool
        .submit(job.sentences[idx], job.voice, { priority: false, owner: job.id, outPath: chunkPath })
        .then(async (result) => {
          if (job.cancelled || job.status === 'cancelled') return;

          const sampleRate = result.sampleRate || FAST_SAMPLE_RATE;
          let dataBytes;
          let durationSec;
          if (result.writtenToDisk) {
            dataBytes = result.dataBytes;
            durationSec = result.durationSec;
          } else {
            const int16Buf = float32ToInt16Buffer(result.pcm);
            await writeFile(chunkPath, int16Buf);
            if (job.cancelled || job.status === 'cancelled') return;
            dataBytes = int16Buf.byteLength;
            durationSec = result.pcm.length / sampleRate;
          }

          job.chunks[idx] = {
            path: chunkPath,
            format: 'pcm',
            dataOffset: 0,
            dataBytes,
            sampleRate,
          };
          job.state[idx] = 'done';
          job.completed += 1;
          job.totalAudioSec += durationSec;
          broadcast(job, 'progress', {
            idx,
            completed: job.completed,
            failed: job.failed,
            total: job.sentences.length,
            durationSec,
            totalAudioSec: job.totalAudioSec,
          });
          maybeFinishJob(job);
        })
        .catch((err) => recordChunkFailure(job, idx, err));
    }
  }

  function dispatchFastJob(job) {
    const capabilities = getCapabilities();
    const macVoice = resolveMacVoice(job.voice, capabilities.macVoices);
    const concurrency = Math.min(fastWorkers, job.sentences.length);
    console.log(
      `[server] job ${job.id} fast-tts voice="${macVoice}" chunks=${job.sentences.length} workers=${concurrency}`,
    );
    let nextIdx = 0;

    const runWorker = async () => {
      while (true) {
        if (job.cancelled || job.status === 'cancelled') return;
        const idx = nextIdx++;
        if (idx >= job.sentences.length) return;

        const outWav = join(job.dir, `chunk-${String(idx).padStart(5, '0')}.wav`);
        try {
          const res = await synthesizeMacChunk(
            job.sentences[idx],
            macVoice,
            outWav,
            job.abortController.signal,
          );
          if (job.cancelled || job.status === 'cancelled') return;

          job.chunks[idx] = {
            path: res.wavPath,
            format: 'wav',
            dataOffset: res.dataOffset,
            dataBytes: res.dataBytes,
            sampleRate: res.sampleRate,
          };
          job.state[idx] = 'done';
          job.completed += 1;
          job.totalAudioSec += res.durationSec;
          broadcast(job, 'progress', {
            idx,
            completed: job.completed,
            failed: job.failed,
            total: job.sentences.length,
            durationSec: res.durationSec,
            totalAudioSec: job.totalAudioSec,
          });
          maybeFinishJob(job);
        } catch (err) {
          recordChunkFailure(job, idx, err);
        }
      }
    };

    for (let w = 0; w < concurrency; w++) {
      runWorker().catch((err) => console.error(`[server] fast worker error:`, err));
    }
  }

  async function restoreFromDisk() {
    const restored = await store.loadPersistedJobs();
    for (const j of restored) jobs.set(j.id, j);
    return restored.length;
  }

  const router = express.Router();

  router.post('/', async (req, res) => {
    const capabilities = getCapabilities();
    const { text, voice = 'af_heart', title = 'Untitled', pdfName, engine = 'auto' } =
      req.body || {};
    if (!text || typeof text !== 'string') {
      return res.status(400).json({ error: 'Field "text" (string) is required.' });
    }

    const useFast = engine === 'fast' && capabilities.fastTts;
    const resolvedEngine = useFast ? 'fast' : 'kokoro';

    if (resolvedEngine === 'kokoro' && !pool.isKokoroReady()) {
      res.set('Retry-After', '5');
      return res.status(503).json({ error: 'Worker pool is still warming.' });
    }

    const rawSentences = splitSentences(text);
    if (!rawSentences.length) {
      return res.status(400).json({ error: 'No speakable sentences found in text.' });
    }
    const sentences = useFast
      ? packFastChunks(rawSentences, fastWorkers)
      : packJobChunks(rawSentences, jobChunkChars);

    const id = makeJobId();
    const jobDir = await store.ensureJobDir(id);
    const safeTitle = String(title).slice(0, 200);
    const safePdfName = String(
      pdfName || (safeTitle.toLowerCase().endsWith('.pdf') ? safeTitle : `${safeTitle}.pdf`),
    ).slice(0, 220);

    const job = {
      id,
      dir: jobDir,
      engine: resolvedEngine,
      voice,
      title: safeTitle,
      pdfName: safePdfName,
      sentences,
      chunks: new Array(sentences.length).fill(null),
      state: new Array(sentences.length).fill('pending'),
      errors: new Array(sentences.length).fill(null),
      completed: 0,
      failed: 0,
      totalAudioSec: 0,
      sampleRate: FAST_SAMPLE_RATE,
      status: 'running',
      createdAt: Date.now(),
      finishedAt: null,
      subscribers: new Set(),
      cancelled: false,
      abortController: new AbortController(),
      mp3Promise: null,
      mp3Path: null,
    };
    jobs.set(id, job);
    await store.saveJobMeta(job).catch((err) => {
      console.warn(`[server] initial job meta write failed for ${id}:`, err.message);
    });

    console.log(
      `[server] job ${id} created engine=${resolvedEngine} voice=${voice} chunks=${sentences.length} title="${job.title}"`,
    );
    if (useFast) dispatchFastJob(job);
    else dispatchKokoroJob(job);

    res.json({
      jobId: id,
      engine: resolvedEngine,
      serverDownload: true,
      ffmpeg: capabilities.ffmpeg,
      voice,
      title: job.title,
      pdfName: job.pdfName,
      totalSentences: sentences.length,
      sentences,
      sampleRate: FAST_SAMPLE_RATE,
      status: job.status,
      createdAt: job.createdAt,
    });
  });

  router.get('/', (_req, res) => {
    res.json({
      jobs: Array.from(jobs.values())
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((j) => ({
          jobId: j.id,
          engine: j.engine,
          serverDownload: true,
          hasMp3: Boolean(j.mp3Path),
          title: j.title,
          pdfName: j.pdfName,
          voice: j.voice,
          status: j.status,
          completed: j.completed,
          failed: j.failed,
          total: j.sentences.length,
          totalAudioSec: j.totalAudioSec,
          sampleRate: j.sampleRate || FAST_SAMPLE_RATE,
          createdAt: j.createdAt,
          finishedAt: j.finishedAt,
        })),
    });
  });

  router.get('/:id', (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: 'job not found' });
    res.json({
      jobId: job.id,
      engine: job.engine,
      serverDownload: true,
      hasMp3: Boolean(job.mp3Path),
      voice: job.voice,
      title: job.title,
      pdfName: job.pdfName,
      totalSentences: job.sentences.length,
      sentences: job.sentences,
      completed: job.completed,
      failed: job.failed,
      totalAudioSec: job.totalAudioSec,
      status: job.status,
      createdAt: job.createdAt,
      finishedAt: job.finishedAt,
      ready: job.state.map((s) => s === 'done'),
      errors: job.errors,
      sampleRate: job.sampleRate || FAST_SAMPLE_RATE,
    });
  });

  router.get('/:id/events', (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: 'job not found' });

    res.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();

    res.write(
      `event: snapshot\ndata: ${JSON.stringify({
        completed: job.completed,
        failed: job.failed,
        total: job.sentences.length,
        status: job.status,
        ready: job.state.map((s) => s === 'done'),
      })}\n\n`,
    );

    if (job.status === 'done' || job.status === 'error' || job.status === 'cancelled') {
      res.write(
        `event: done\ndata: ${JSON.stringify({
          completed: job.completed,
          failed: job.failed,
          total: job.sentences.length,
          status: job.status,
        })}\n\n`,
      );
      res.end();
      return;
    }

    const hb = setInterval(() => {
      try {
        res.write(`: ping\n\n`);
      } catch {}
    }, 20_000);
    hb.unref?.();

    job.subscribers.add(res);
    req.on('close', () => {
      clearInterval(hb);
      job.subscribers.delete(res);
    });
  });

  router.get('/:id/pcm/:idx', async (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: 'job not found' });
    const idx = Number(req.params.idx);
    if (!Number.isInteger(idx) || idx < 0 || idx >= job.sentences.length) {
      return res.status(400).json({ error: 'idx out of range' });
    }
    const state = job.state[idx];
    if (state === 'pending') {
      res.set('Retry-After', '2');
      return res.status(503).json({ error: 'pcm not ready' });
    }
    if (state === 'failed') {
      return res.status(500).json({ error: job.errors[idx] || 'synthesis failed' });
    }
    const chunk = job.chunks[idx];
    if (!chunk) return res.status(410).json({ error: 'pcm already freed' });

    try {
      const fh = await open(chunk.path, 'r');
      let int16Buf;
      try {
        int16Buf = Buffer.allocUnsafe(chunk.dataBytes);
        await fh.read(int16Buf, 0, chunk.dataBytes, chunk.dataOffset || 0);
      } finally {
        await fh.close();
      }
      const pcm = int16BufferToFloat32(int16Buf);
      const buf = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
      res.set('Content-Type', 'application/octet-stream');
      res.set('X-Sample-Rate', String(chunk.sampleRate || FAST_SAMPLE_RATE));
      res.set('X-Sentence-Index', String(idx));
      res.set('X-Sentence-Text', encodeURIComponent(job.sentences[idx]));
      res.set('X-Duration-Seconds', (pcm.length / (chunk.sampleRate || FAST_SAMPLE_RATE)).toFixed(3));
      res.send(buf);
    } catch (err) {
      console.error(`[server] /api/jobs/${job.id}/pcm/${idx} read error:`, err);
      if (!res.headersSent) res.status(500).json({ error: 'Failed to read chunk audio' });
    }
  });

  router.get('/:id/download', async (req, res) => {
    const capabilities = getCapabilities();
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: 'job not found' });
    if (job.status !== 'done') {
      return res.status(409).json({ error: `Job is ${job.status}, not ready for download.` });
    }

    const readyChunks = job.chunks.filter(Boolean);
    const requestedFormat = String(
      req.query.format || (capabilities.ffmpeg || job.mp3Path ? 'mp3' : 'wav'),
    ).toLowerCase();
    const canServeMp3 = Boolean(job.mp3Path) || capabilities.ffmpeg;
    const format = requestedFormat === 'mp3' && canServeMp3 ? 'mp3' : 'wav';
    const silenceMs = Math.max(0, Math.min(2000, Number(req.query.silenceMs ?? 150) || 0));
    const stem = sanitizeDownloadStem(job.title);
    const disposition = req.query.inline === '1' ? 'inline' : 'attachment';

    try {
      if (format === 'mp3') {
        const mp3Path = await ensureJobMp3(job, silenceMs);
        res.set('Content-Type', 'audio/mpeg');
        res.set('Content-Disposition', `${disposition}; filename="${stem}.mp3"`);
        res.sendFile(mp3Path);
        return;
      }

      if (!readyChunks.length) {
        return res.status(410).json({ error: 'No audio chunks available for this job.' });
      }
      const sampleRate = readyChunks[0].sampleRate || job.sampleRate || FAST_SAMPLE_RATE;

      const silenceSamples = Math.max(0, Math.round((silenceMs / 1000) * sampleRate));
      const silenceBuf = silenceSamples > 0 ? Buffer.alloc(silenceSamples * 2) : null;
      let totalDataBytes = 0;
      for (let i = 0; i < readyChunks.length; i++) {
        totalDataBytes += readyChunks[i].dataBytes;
        if (silenceBuf && i < readyChunks.length - 1) totalDataBytes += silenceBuf.byteLength;
      }

      res.set('Content-Type', 'audio/wav');
      res.set('Content-Length', String(44 + totalDataBytes));
      res.set('Content-Disposition', `${disposition}; filename="${stem}.wav"`);
      res.write(buildWavHeader(totalDataBytes, sampleRate));

      for (let i = 0; i < readyChunks.length; i++) {
        if (res.writableEnded || res.destroyed) break;
        const c = readyChunks[i];
        if (c.dataBytes > 0) {
          await new Promise((resolveStream, rejectStream) => {
            const rs = createReadStream(c.path, {
              start: c.dataOffset || 0,
              end: (c.dataOffset || 0) + c.dataBytes - 1,
            });
            rs.on('error', rejectStream);
            rs.on('end', resolveStream);
            rs.pipe(res, { end: false });
          });
        }
        if (silenceBuf && i < readyChunks.length - 1 && !res.destroyed) {
          if (!res.write(silenceBuf)) {
            await new Promise((r) => res.once('drain', r));
          }
        }
      }
      res.end();
    } catch (err) {
      console.error(`[server] /api/jobs/${job.id}/download error:`, err);
      if (!res.headersSent) res.status(500).json({ error: err.message || 'Download failed' });
      else res.end();
    }
  });

  router.delete('/:id', async (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: 'job not found' });
    job.cancelled = true;
    job.status = 'cancelled';
    job.finishedAt = Date.now();
    try {
      job.abortController?.abort();
    } catch {}
    const dropped = pool.cancelQueued(job.id);
    broadcast(job, 'done', {
      completed: job.completed,
      failed: job.failed,
      total: job.sentences.length,
      status: 'cancelled',
    });
    for (const r of job.subscribers) {
      try {
        r.end();
      } catch {}
    }
    job.subscribers.clear();
    jobs.delete(job.id);
    await store.deleteJobDir(job.id);
    console.log(`[server] job ${job.id} deleted (dropped ${dropped} queued chunks)`);
    res.json({ ok: true });
  });

  return { jobs, restoreFromDisk, router };
}
