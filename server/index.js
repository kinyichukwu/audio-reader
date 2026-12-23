/**
 * server/index.js — Auditory Architect TTS & shared library server.
 *
 * Modular architecture:
 *   • config.js         — env vars, paths, voice roster, LAN IP, model preflight
 *   • worker-pool.js    — forked ONNX CPU pool + optional Apple Silicon MLX GPU worker
 *   • fast-tts.js       — macOS native speech + parallel ffmpeg MP3 assembly
 *   • store.js          — atomic disk persistence for library & jobs/MP3s
 *   • jobs-service.js   — /api/jobs background synthesis, SSE, and streaming download
 *   • library-router.js — /api/library CRUD & Mac ↔ Phone sync endpoints
 *
 * Also serves the built frontend (`../dist`) on the same port when present so
 * phones on LAN or Tailscale only need a single URL.
 */

import express from 'express';
import cors from 'cors';
import { env } from '@huggingface/transformers';
import { access } from 'node:fs/promises';
import { join, sep } from 'node:path';
import os from 'node:os';
import {
  DATA_DIR,
  DISABLE_MLX,
  DIST_DIR,
  DTYPE,
  FAST_WORKERS,
  JOB_CHUNK_CHARS,
  MODELS_DIR,
  ORT_THREADS,
  PORT,
  SHIPPED_VOICES,
  WORKER_COUNT,
  getLanIp,
  preflight,
} from './config.js';
import { createAnnotationsRouter } from './annotations-router.js';
import { detectCapabilities } from './fast-tts.js';
import { createIngestRouter } from './ingest-router.js';
import { createJobsService } from './jobs-service.js';
import { createLibraryRouter } from './library-router.js';
import { createPodcastRouter } from './podcast-router.js';
import { createStore } from './store.js';
import { clampSpeed, splitSentences } from './text.js';
import { createWorkerPool } from './worker-pool.js';

env.allowRemoteModels = false;
env.cacheDir = MODELS_DIR;
env.backends.onnx.wasm.numThreads = 1;

console.log(`========================================`);
console.log(`Kokoro-82M TTS backend`);
console.log(`  dtype:    ${DTYPE}`);
console.log(`  port:     ${PORT}`);
console.log(`  workers:  ${WORKER_COUNT} (${os.cpus().length} CPUs visible)`);
console.log(`  cache:    ./public/models/ (offline, LFS-tracked)`);
console.log(`========================================`);

let capabilities = { fastTts: false, ffmpeg: false, ffmpegPath: null, macVoices: [] };
const store = createStore(DATA_DIR);
const pool = createWorkerPool({
  workerCount: WORKER_COUNT,
  dtype: DTYPE,
  ortThreads: ORT_THREADS,
  disableMlx: DISABLE_MLX,
});
const jobsService = createJobsService({
  pool,
  store,
  getCapabilities: () => capabilities,
  fastWorkers: FAST_WORKERS,
  jobChunkChars: JOB_CHUNK_CHARS,
});

const app = express();
app.use(
  cors({
    exposedHeaders: ['X-Sample-Rate', 'X-Duration-Seconds', 'X-Sentence-Count', 'Content-Disposition'],
  }),
);
app.use(express.json({ limit: '25mb' }));
app.use((err, _req, res, next) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Malformed JSON body.' });
  }
  next(err);
});

/* -------------------------- Health & TTS -------------------------- */

app.get('/api/health', (_req, res) => {
  const lanIp = getLanIp();
  res.json({
    ready: pool.isKokoroReady() || capabilities.fastTts,
    kokoroReady: pool.isKokoroReady(),
    mlxGpu: pool.isMlxReady(),
    fastTts: capabilities.fastTts,
    ffmpeg: capabilities.ffmpeg,
    defaultEngine: 'kokoro',
    dtype: DTYPE,
    sampleRate: 24000,
    workers: WORKER_COUNT,
    fastWorkers: FAST_WORKERS,
    voices: SHIPPED_VOICES,
    pid: process.pid,
    lanIp: lanIp ?? null,
  });
});

app.post('/api/generate', async (req, res) => {
  try {
    if (!pool.isCpuReady()) {
      res.set('Retry-After', '5');
      return res.status(503).json({ error: 'Worker pool is still warming.' });
    }
    const { text, voice = 'af_heart', speed = 1 } = req.body || {};
    if (!text || typeof text !== 'string') {
      return res.status(400).json({ error: 'Field "text" (string) is required.' });
    }
    const resolvedSpeed = clampSpeed(speed, 1);

    const preview = text.replace(/\s+/g, ' ').slice(0, 40);
    console.log(`[server] generate voice=${voice} speed=${resolvedSpeed} "${preview}…"`);

    const { pcm, sampleRate } = await pool.submit(text, voice, {
      priority: true,
      speed: resolvedSpeed,
    });
    const buffer = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);

    res.set('Content-Type', 'application/octet-stream');
    res.set('X-Sample-Rate', String(sampleRate));
    res.set('X-Duration-Seconds', (pcm.length / sampleRate).toFixed(3));
    res.send(buffer);
  } catch (err) {
    console.error(`[server] /api/generate error:`, err);
    if (!res.headersSent) res.status(500).json({ error: err.message });
  }
});

app.post('/api/stream', async (req, res) => {
  try {
    if (!pool.isCpuReady()) {
      res.set('Retry-After', '5');
      return res.status(503).json({ error: 'Worker pool is still warming.' });
    }
    const { text, voice = 'af_heart', speed = 1 } = req.body || {};
    if (!text || typeof text !== 'string') {
      return res.status(400).json({ error: 'Field "text" (string) is required.' });
    }
    const resolvedSpeed = clampSpeed(speed, 1);

    res.set('Content-Type', 'application/octet-stream');
    res.set('X-Stream-Format', 'kokoro-v1');
    res.set('Transfer-Encoding', 'chunked');
    res.flushHeaders?.();

    const header = Buffer.alloc(4);
    header.writeUInt32BE(24000, 0);
    res.write(header);

    const sentences = splitSentences(text);
    const preview = text.replace(/\s+/g, ' ').slice(0, 40);
    console.log(
      `[server] stream voice=${voice} speed=${resolvedSpeed} sentences=${sentences.length} "${preview}…"`,
    );

    const streamOwner = pool.nextOwnerTag('stream');
    let cancelled = false;
    res.on('close', () => {
      cancelled = true;
      pool.cancelQueued(streamOwner);
    });

    const results = sentences.map((s) => {
      const promise = pool.submit(s, voice, {
        priority: true,
        owner: streamOwner,
        speed: resolvedSpeed,
      });
      promise.catch(() => {});
      return { sentence: s, promise };
    });

    let written = 0;
    for (let i = 0; i < results.length; i++) {
      if (cancelled) break;
      let out;
      try {
        out = await results[i].promise;
      } catch (err) {
        console.error(`[server] stream sentence ${i} failed:`, err.message);
        break;
      }
      if (cancelled) break;

      const sentenceBuf = Buffer.from(results[i].sentence, 'utf-8');
      const pcmBuf = Buffer.from(out.pcm.buffer, out.pcm.byteOffset, out.pcm.byteLength);

      const lens = Buffer.alloc(8);
      lens.writeUInt32BE(sentenceBuf.length, 0);
      lens.writeUInt32BE(pcmBuf.length, 4);

      res.write(lens.subarray(0, 4));
      res.write(sentenceBuf);
      res.write(lens.subarray(4, 8));
      res.write(pcmBuf);
      written += 1;
    }

    console.log(
      `[server] stream done sentences=${written}/${sentences.length}${cancelled ? ' (cancelled)' : ''}`,
    );
    res.end();
  } catch (err) {
    console.error(`[server] /api/stream error:`, err);
    if (!res.headersSent) res.status(500).json({ error: err.message });
    else res.end();
  }
});

/* ------------------------- Sub-routers ---------------------------- */

app.use('/api/jobs', jobsService.router);
app.use('/api/library', createLibraryRouter(store));
app.use('/api/annotations', createAnnotationsRouter(store));
app.use('/api/ingest-url', createIngestRouter());
app.use(
  '/api/podcast.xml',
  createPodcastRouter({
    jobsService,
    getCapabilities: () => capabilities,
    port: PORT,
  }),
);

// Unknown /api/* routes always return JSON 404 (never fall through to SPA HTML).
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'API route not found' });
});

/* ----------------------------- Boot ------------------------------- */

process.on('uncaughtException', (err) => console.error(`[server] uncaughtException:`, err));
process.on('unhandledRejection', (err) => console.error(`[server] unhandledRejection:`, err));

await preflight();
capabilities = await detectCapabilities();
await store.init();
const restoredCount = await jobsService.restoreFromDisk();
console.log(
  `[server] data=${store.root} restoredJobs=${restoredCount} ` +
    `fast-tts=${capabilities.fastTts ? `enabled (${FAST_WORKERS} workers)` : 'unavailable'} ` +
    `ffmpeg=${capabilities.ffmpeg ? capabilities.ffmpegPath : 'unavailable'}`,
);

// Single-origin serving: serve ../dist alongside /api/* when built.
let servingStaticDist = false;
try {
  await access(join(DIST_DIR, 'index.html'));
  servingStaticDist = true;
  const assetsPrefix = join(DIST_DIR, 'assets') + sep;
  const ortPrefix = join(DIST_DIR, 'ort') + sep;
  app.use(
    express.static(DIST_DIR, {
      setHeaders(res, filePath) {
        if (
          /(?:sw\.js|registerSW\.js|manifest\.json|manifest\.webmanifest|index\.html)$/.test(
            filePath,
          )
        ) {
          res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
        } else if (filePath.startsWith(assetsPrefix) || filePath.startsWith(ortPrefix)) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          if (filePath.startsWith(ortPrefix)) {
            res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
          }
        }
      },
    }),
  );
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api')) return next();
    res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
    res.sendFile(join(DIST_DIR, 'index.html'));
  });
} catch {
  // No dist/ build present (pure dev-API mode) — Vite serves the frontend.
}

pool.start();
app.listen(PORT, () => {
  const lanIp = getLanIp();
  console.log(`[server] listening on http://localhost:${PORT}`);
  if (servingStaticDist) {
    console.log(`[server] serving built app (dist/) on http://localhost:${PORT}`);
    if (lanIp) console.log(`[server] phone / LAN URL → http://${lanIp}:${PORT}`);
  }
});
