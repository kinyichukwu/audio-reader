/**
 * server/index.js — Kokoro-82M TTS backend.
 *
 * Architecture: a tiny Express router in the main process fronting a
 * pool of `child_process.fork()` children, each holding its own
 * KokoroTTS instance. N workers means N sentences synthesize in
 * parallel — on an M-series laptop that's a 3-4× speedup over
 * single-threaded inference, and the client can pipeline ahead without
 * sitting on HTTP round-trips.
 *
 * Why child_process.fork, NOT worker_threads: onnxruntime-node's native
 * binding crashes with `FATAL ERROR: v8::HandleScope::CreateHandle()`
 * when `Run()` is invoked from a V8 worker thread. ORT assumes the
 * main-thread HandleScope. Forked processes each get a fresh main
 * thread and the problem goes away.
 *
 * Why NOT cluster: cluster forks AND sets up socket-handle passing for
 * shared listeners — that handle-passing path is what triggered the
 * `libc++abi: mutex lock failed` abort we saw earlier. Plain fork()
 * with no shared sockets is fine.
 *
 * Why no in-thread serialize(): we tested concurrent Run() on a single
 * session — ORT locks internally, so 5 parallel calls still ran 5×
 * sequential. Real parallelism requires separate sessions, which is
 * exactly what the pool gives us.
 *
 * Runtime is fully offline: weights ship in public/models/ via Git LFS.
 * No network calls after `git clone && git lfs pull`.
 *
 * Endpoints
 * ---------
 *   GET  /api/health    → { ready, voices[], dtype, sampleRate, workers }
 *   POST /api/generate  → raw Float32 PCM + X-Sample-Rate + X-Duration-Seconds
 *   POST /api/stream    → HTTP-chunked stream of sentence frames:
 *                         [4-byte BE sampleRate][4-byte BE sentence byte-len]
 *                         [sentence utf8][4-byte BE pcm byte-len][Float32 LE pcm]
 *                         …repeated per sentence, terminated by EOF.
 *
 * Config (env)
 * ------------
 *   PORT          default 3101
 *   WORKER_COUNT  default min(3, physicalCores - 1)
 *   DTYPE         default q8
 */

import express from 'express';
import cors from 'cors';
import { env } from '@huggingface/transformers';
import { fork, spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { access, open, writeFile } from 'node:fs/promises';
import { resolve, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import {
  FAST_SAMPLE_RATE,
  assembleMp3WithFfmpeg,
  buildWavHeader,
  detectCapabilities,
  float32ToInt16Buffer,
  int16BufferToFloat32,
  packFastChunks,
  resolveMacVoice,
  synthesizeMacChunk,
} from './fast-tts.js';
import { createStore, isValidId } from './store.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

env.allowRemoteModels = false;
env.cacheDir = resolve(__dirname, '../public/models');
env.backends.onnx.wasm.numThreads = 1;

const PORT = Number(process.env.PORT || 3101);

/** Return the first non-loopback IPv4 address on this machine, or null. */
function getLanIp() {
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const iface of ifaces[name] || []) {
      if (iface.family === 'IPv4' && !iface.internal) return iface.address;
    }
  }
  return null;
}
const MODEL_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX';
const DTYPE = process.env.DTYPE || 'q8';
// Default workers = all logical CPUs, capped at 10 (each carries ~150 MB
// resident). On a 10-core machine that's 10 workers / 1.5 GB — fine on any
// 16 GB+ machine. Override with WORKER_COUNT=N (e.g. WORKER_COUNT=4 on
// RAM-limited devices).
const WORKER_COUNT = Number(
  process.env.WORKER_COUNT || Math.min(10, Math.max(1, os.cpus().length || 4)),
);
// 1 ORT thread per worker prevents N workers from oversubscribing cores with N×CPUs threads.
const ORT_THREADS = Number(process.env.ORT_THREADS || 1);
// Max characters per packed chunk for background jobs (Kokoro sweet spot is ~280–350 chars).
const JOB_CHUNK_CHARS = Math.max(80, Number(process.env.JOB_CHUNK_CHARS || 320));

console.log(`========================================`);
console.log(`Kokoro-82M TTS backend`);
console.log(`  dtype:    ${DTYPE}`);
console.log(`  port:     ${PORT}`);
console.log(`  workers:  ${WORKER_COUNT} (${os.cpus().length} CPUs visible)`);
console.log(`  cache:    ./public/models/ (offline, LFS-tracked)`);
console.log(`========================================`);
console.log(`Remote fetches are DISABLED. Weights are expected on disk;`);
console.log(`if load fails, run: git lfs install && git lfs pull`);
console.log(`========================================`);

/* ---------------------------------------------------------------- */
/* Preflight                                                          */
/* ---------------------------------------------------------------- */
/**
 * Verify the weights exist on disk before spawning any worker. A missing
 * Git-LFS pull produces one clear error here instead of N cryptic worker
 * boot failures.
 */
async function preflight() {
  const must = [
    resolve(__dirname, '../public/models', MODEL_ID, 'config.json'),
    resolve(__dirname, '../public/models', MODEL_ID, 'tokenizer.json'),
    resolve(
      __dirname,
      '../public/models',
      MODEL_ID,
      'onnx',
      `model${DTYPE === 'fp32' ? '' : `_${DTYPE === 'q8' ? 'quantized' : DTYPE}`}.onnx`,
    ),
    resolve(__dirname, '../public/models', MODEL_ID, 'voices/af_heart.bin'),
  ];
  const missing = [];
  for (const p of must) {
    try { await access(p); } catch { missing.push(p); }
  }
  if (missing.length) {
    console.error(`[server] model weights missing:`);
    for (const p of missing) console.error(`  ${p}`);
    console.error(`[server] Fresh clone? Run: git lfs install && git lfs pull`);
    process.exit(1);
  }
}

/* ---------------------------------------------------------------- */
/* Worker pool                                                         */
/* ---------------------------------------------------------------- */
/**
 * Each worker object tracks its readiness and its current job. The
 * pool keeps a list of idle workers (FIFO — not really important) and
 * a queue of pending tasks. `submit(task)` returns a Promise that
 * resolves when some worker delivers `{ok:true, pcm, sampleRate}`.
 *
 * On worker crash, the pending job rejects and the worker is replaced.
 * That keeps the pool self-healing without requiring the caller to
 * retry manually.
 */
const workers = [];           // all CPU ONNX workers
const idle = [];              // subset of CPU workers that are ready and unoccupied
let mlxWorker = null;         // optional Apple Silicon Metal GPU Kokoro worker
const priorityQueue = [];     // interactive /api/generate & /api/stream tasks
const bulkQueue = [];         // background /api/jobs tasks
let nextTaskId = 1;
const activeVoiceSet = new Set(); // voices the first worker has reported

/**
 * Spawn a persistent Apple Silicon Metal GPU Kokoro worker (server/mlx-worker.py)
 * if server/.venv/bin/python is installed. Runs in parallel with CPU workers
 * so Kokoro jobs use BOTH the Metal GPU and CPU cores simultaneously.
 */
async function maybeSpawnMlxWorker() {
  if (process.env.DISABLE_MLX === '1') return;
  const pyBin = resolve(__dirname, '.venv/bin/python');
  const scriptPath = resolve(__dirname, 'mlx-worker.py');
  try {
    await access(pyBin);
    await access(scriptPath);
  } catch {
    return;
  }

  const child = spawn(pyBin, [scriptPath], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env },
  });
  const state = {
    child,
    ready: false,
    busy: false,
    pending: null, // { id, resolve, reject }
  };
  mlxWorker = state;

  const rl = createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.type === 'ready') {
      state.ready = true;
      state.busy = false;
      console.log(`[server] MLX Metal GPU Kokoro worker ${msg.pid} ready`);
      drainQueue();
      return;
    }
    const pending = state.pending;
    if (!pending || pending.id !== msg.id) return;
    state.pending = null;
    state.busy = false;
    if (msg.ok) {
      pending.resolve({
        writtenToDisk: true,
        sampleRate: msg.sampleRate || FAST_SAMPLE_RATE,
        dataBytes: msg.dataBytes,
        durationSec: msg.durationSec,
      });
    } else {
      pending.reject(new Error(msg.error || 'mlx inference failed'));
    }
    drainQueue();
  });

  child.on('exit', (code, signal) => {
    if (state.pending) {
      state.pending.reject(new Error(`mlx worker exited (code=${code}, signal=${signal})`));
      state.pending = null;
    }
    if (mlxWorker === state) mlxWorker = null;
    console.warn(`[server] MLX worker exited code=${code} signal=${signal}`);
  });
}

function spawnWorker() {
  const child = fork(resolve(__dirname, 'tts-worker.js'), [], {
    // Silent=false lets worker stdout/stderr surface in the parent
    // terminal, which is what we want for dev. Pass DTYPE + ORT_THREADS through.
    env: { ...process.env, DTYPE, ORT_THREADS: String(ORT_THREADS) },
    // V8 structured clone transfers Float32Array PCM in raw binary instead of
    // JSON-stringifying 120k floats per chunk.
    serialization: 'advanced',
  });
  const state = {
    child,
    ready: false,
    pending: null, // { id, resolve, reject } when busy
  };
  workers.push(state);

  child.on('message', (msg) => {
    if (msg.type === 'ready') {
      state.ready = true;
      idle.push(state);
      console.log(`[server] worker ${msg.pid} ready (${idle.length}/${WORKER_COUNT})`);
      drainQueue();
      return;
    }
    const pending = state.pending;
    if (!pending || pending.id !== msg.id) {
      console.warn(`[server] worker reply for unknown id ${msg.id}`);
      return;
    }
    state.pending = null;
    idle.push(state);
    if (msg.ok) {
      const pcm = msg.pcm instanceof Float32Array ? msg.pcm : Float32Array.from(msg.pcm);
      pending.resolve({ pcm, sampleRate: msg.sampleRate });
    } else {
      pending.reject(new Error(msg.error || 'inference failed'));
    }
    drainQueue();
  });

  child.on('error', (err) => {
    console.error(`[server] worker error:`, err);
    if (state.pending) state.pending.reject(err);
    state.pending = null;
  });

  child.on('exit', (code, signal) => {
    const idx = workers.indexOf(state);
    if (idx >= 0) workers.splice(idx, 1);
    const idleIdx = idle.indexOf(state);
    if (idleIdx >= 0) idle.splice(idleIdx, 1);
    if (state.pending) {
      state.pending.reject(new Error(`worker exited (code=${code}, signal=${signal})`));
      state.pending = null;
    }
    console.error(`[server] worker exited code=${code} signal=${signal}; respawning`);
    spawnWorker();
  });
}

function drainQueue() {
  // Prefer the Metal GPU MLX worker for disk-backed bulk tasks when idle
  // (it's ~5× faster per chunk than a single CPU worker and frees CPU cores).
  if (mlxWorker && mlxWorker.ready && !mlxWorker.busy && bulkQueue.length) {
    const idx = bulkQueue.findIndex((j) => Boolean(j.outPath));
    if (idx >= 0) {
      const [job] = bulkQueue.splice(idx, 1);
      mlxWorker.busy = true;
      mlxWorker.pending = { id: job.id, resolve: job.resolve, reject: job.reject };
      mlxWorker.child.stdin.write(
        JSON.stringify({ id: job.id, text: job.text, voice: job.voice, outPath: job.outPath }) + '\n',
      );
    }
  }

  while (idle.length && (priorityQueue.length || bulkQueue.length)) {
    const slot = idle.shift();
    const job = priorityQueue.length ? priorityQueue.shift() : bulkQueue.shift();
    slot.pending = { id: job.id, resolve: job.resolve, reject: job.reject };
    slot.child.send({ id: job.id, text: job.text, voice: job.voice });
  }
}

/** Enqueue a chunk for inference. Resolves to { pcm, sampleRate } or { writtenToDisk, ... }. */
function submit(text, voice, { priority = false, owner = null, outPath = null } = {}) {
  return new Promise((resolve, reject) => {
    const target = priority ? priorityQueue : bulkQueue;
    target.push({ id: nextTaskId++, text, voice, owner, outPath, resolve, reject });
    drainQueue();
  });
}

/** Purge all not-yet-started queued tasks belonging to `owner` (e.g. a cancelled job). */
function cancelQueued(owner) {
  if (!owner) return 0;
  let dropped = 0;
  for (const q of [priorityQueue, bulkQueue]) {
    for (let i = q.length - 1; i >= 0; i--) {
      if (q[i].owner === owner) {
        const [removed] = q.splice(i, 1);
        removed.reject(new Error('cancelled'));
        dropped += 1;
      }
    }
  }
  return dropped;
}

function poolReady() {
  return workers.length > 0 && workers.every((w) => w.ready);
}

/* ---------------------------------------------------------------- */
/* HTTP                                                                */
/* ---------------------------------------------------------------- */
const app = express();
app.use(cors({ exposedHeaders: ['X-Sample-Rate', 'X-Duration-Seconds', 'X-Sentence-Count', 'Content-Disposition'] }));
app.use(express.json({ limit: '25mb' }));
app.use((err, _req, res, next) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Malformed JSON body.' });
  }
  next(err);
});

let capabilities = { fastTts: false, ffmpeg: false, ffmpegPath: null, macVoices: [] };
const store = createStore(process.env.DATA_DIR || resolve(__dirname, 'data'));
const FAST_WORKERS = Number(
  process.env.FAST_WORKERS || Math.min(10, Math.max(2, os.cpus().length || 4)),
);

app.get('/api/health', (_req, res) => {
  const lanIp = getLanIp();
  res.json({
    ready: poolReady() || Boolean(mlxWorker?.ready) || capabilities.fastTts,
    kokoroReady: poolReady() || Boolean(mlxWorker?.ready),
    mlxGpu: Boolean(mlxWorker?.ready),
    fastTts: capabilities.fastTts,
    ffmpeg: capabilities.ffmpeg,
    defaultEngine: 'kokoro',
    dtype: DTYPE,
    sampleRate: 24000,
    workers: WORKER_COUNT,
    fastWorkers: FAST_WORKERS,
    voices: Array.from(activeVoiceSet),
    pid: process.pid,
    lanIp: lanIp ?? null,
  });
});

app.post('/api/generate', async (req, res) => {
  try {
    if (!poolReady()) {
      res.set('Retry-After', '5');
      return res.status(503).json({ error: 'Worker pool is still warming.' });
    }
    const { text, voice = 'af_heart' } = req.body || {};
    if (!text || typeof text !== 'string') {
      return res.status(400).json({ error: 'Field "text" (string) is required.' });
    }

    const preview = text.replace(/\s+/g, ' ').slice(0, 40);
    console.log(`[server] generate voice=${voice} "${preview}…"`);

    const { pcm, sampleRate } = await submit(text, voice, { priority: true });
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

/**
 * Split text into sentences for the stream endpoint. kokoro-js 1.2.1's
 * own `stream()` drops the final sentence and hangs, so we split
 * ourselves. Regex keeps terminal punctuation attached, collapses
 * whitespace, drops empties. Abbreviations aren't special-cased —
 * OK for PDF-extracted prose.
 */
function splitSentences(text) {
  return text
    .replace(/\s+/g, ' ')
    .trim()
    .split(/(?<=[.!?])\s+/u)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Pack consecutive short sentences into ~320-char chunks for background jobs.
 * Kokoro-82M has substantial fixed per-call overhead; packing 3–5 short
 * sentences into one forward pass cuts ONNX invocations, IPC, HTTP GETs, and
 * IndexedDB writes by ~3× while improving natural cross-sentence prosody.
 * Chunk 0 is kept as a single sentence so time-to-first-audio stays instant.
 */
function packJobChunks(sentences, maxChars = JOB_CHUNK_CHARS) {
  if (sentences.length <= 1) return sentences;
  const chunks = [sentences[0]];
  let buf = '';
  for (let i = 1; i < sentences.length; i++) {
    const s = sentences[i];
    if (!buf) {
      buf = s;
    } else if (buf.length + 1 + s.length <= maxChars) {
      buf = `${buf} ${s}`;
    } else {
      chunks.push(buf);
      buf = s;
    }
  }
  if (buf) chunks.push(buf);
  return chunks;
}

/**
 * Sentence-streaming endpoint. Dispatches every sentence to the pool
 * in parallel with an in-order output buffer: if sentence 5 finishes
 * before sentence 3, we hold it until 3 and 4 ship first. This keeps
 * audio playback ordered on the client while still getting the full
 * parallel throughput of the pool.
 *
 * Frame format:
 *   Header (once):     uint32 BE  sampleRate
 *   Per sentence:      uint32 BE  sentence byte-len
 *                      bytes      sentence (utf-8)
 *                      uint32 BE  pcm byte-len
 *                      bytes      pcm (Float32 little-endian)
 *   End of stream:     TCP close.
 */
app.post('/api/stream', async (req, res) => {
  try {
    if (!poolReady()) {
      res.set('Retry-After', '5');
      return res.status(503).json({ error: 'Worker pool is still warming.' });
    }
    const { text, voice = 'af_heart' } = req.body || {};
    if (!text || typeof text !== 'string') {
      return res.status(400).json({ error: 'Field "text" (string) is required.' });
    }

    res.set('Content-Type', 'application/octet-stream');
    res.set('X-Stream-Format', 'kokoro-v1');
    res.set('Transfer-Encoding', 'chunked');
    res.flushHeaders?.();

    const header = Buffer.alloc(4);
    header.writeUInt32BE(24000, 0);
    res.write(header);

    const sentences = splitSentences(text);
    const preview = text.replace(/\s+/g, ' ').slice(0, 40);
    console.log(`[server] stream voice=${voice} sentences=${sentences.length} "${preview}…"`);

    // Client-disconnect signal. We watch `res` (not `req`) because
    // express.json has already ended `req` by the time we're here.
    const streamOwner = `stream-${nextTaskId}`;
    let cancelled = false;
    res.on('close', () => {
      cancelled = true;
      cancelQueued(streamOwner);
    });

    // Fire every sentence in parallel — the pool limits actual
    // concurrency to WORKER_COUNT. Results come back in arbitrary
    // order but we ship them in document order.
    const results = sentences.map((s) => {
      const promise = submit(s, voice, { priority: true, owner: streamOwner });
      // Suppress unhandledRejection if client disconnects and cancelQueued rejects remaining items.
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
      const pcm = out.pcm;
      const pcmBuf = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);

      const lens = Buffer.alloc(8);
      lens.writeUInt32BE(sentenceBuf.length, 0);
      lens.writeUInt32BE(pcmBuf.length, 4);

      res.write(lens.subarray(0, 4));
      res.write(sentenceBuf);
      res.write(lens.subarray(4, 8));
      res.write(pcmBuf);
      written += 1;
    }

    console.log(`[server] stream done sentences=${written}/${sentences.length}${cancelled ? ' (cancelled)' : ''}`);
    res.end();
  } catch (err) {
    console.error(`[server] /api/stream error:`, err);
    if (!res.headersSent) res.status(500).json({ error: err.message });
    else res.end();
  }
});

/* ---------------------------------------------------------------- */
/* Job registry (background synthesis)                                 */
/* ---------------------------------------------------------------- */
/**
 * A "job" is the whole-document synthesis flow. The client POSTs the
 * full text once, gets back a jobId, and then drives progress at its
 * own pace — SSE for live updates, per-sentence GET for PCM — so it
 * can persist everything to IndexedDB and survive refreshes / crashes.
 *
 * Lifecycle
 * ---------
 *   POST /api/jobs           → create, split sentences, dispatch all to
 *                              the pool, return { jobId, sentences[] }.
 *   GET  /api/jobs/:id       → summary { status, completed, total, ... }
 *   GET  /api/jobs/:id/events → SSE; emits `progress` per sentence,
 *                              terminates with `done` or `error`.
 *   GET  /api/jobs/:id/pcm/:idx → raw Float32 PCM for a finished sentence,
 *                              503 Retry-After if not ready yet.
 *   DELETE /api/jobs/:id     → cancel + evict from memory.
 *
 * State is in-memory. A server restart loses active jobs; the client
 * detects that (GET returns 404) and recreates. For v1 that's fine —
 * the server is local to the user's machine. Disk-backed persistence
 * is a future upgrade.
 *
 * Memory: each sentence holds ~2-5s of 24 kHz Float32 (≈300-600 KB).
 * A 500-sentence book ≈ 250 MB of PCM in RAM until the client drains
 * it. We evict a job's PCM once every sentence has been GET'd at least
 * once — the client only needs each one once (writes it to IndexedDB
 * and moves on). Jobs linger 1h after completion for re-downloads.
 */
const jobs = new Map(); // jobId -> JobRecord

/**
 * @typedef {Object} JobRecord
 * @property {string} id
 * @property {string} voice
 * @property {string} title
 * @property {string[]} sentences         — in document order
 * @property {Array<Float32Array|null>} pcm — parallel to sentences, null until synthesized
 * @property {Array<'pending'|'done'|'failed'>} state
 * @property {Array<string|null>} errors  — per-sentence error if state[i]==='failed'
 * @property {number} completed
 * @property {number} failed
 * @property {'running'|'done'|'cancelled'|'error'} status
 * @property {number} createdAt
 * @property {number|null} finishedAt
 * @property {Set<express.Response>} subscribers — open SSE connections
 * @property {boolean} cancelled          — set by DELETE; workers don't un-run, but we skip dispatch of unstarted sentences
 * @property {Set<number>} drained        — indices whose PCM has been GET'd ≥ once (so we can free memory)
 */

function makeJobId() {
  // 96-bit urandom base36 — enough to make collisions astronomically unlikely.
  const a = Math.floor(Math.random() * 0xffffffff).toString(36);
  const b = Math.floor(Math.random() * 0xffffffff).toString(36);
  const c = Date.now().toString(36);
  return `${c}-${a}${b}`;
}

/** Broadcast an SSE event to every subscriber of a job. */
function broadcast(job, event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of job.subscribers) {
    try { res.write(payload); } catch { /* listener died; cleanup on 'close' */ }
  }
}

/**
 * Assemble (or reuse) the job's MP3 file on disk. Shared between background
 * pre-assembly on job completion and on-demand `/download?format=mp3`.
 */
function ensureJobMp3(job, silenceMs = 150) {
  if (job.mp3Path) return Promise.resolve(job.mp3Path);
  if (job.mp3Promise) return job.mp3Promise;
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
      console.log(`[server] job ${job.id} ffmpeg MP3 assembled in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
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

/** Mark a job done when all chunks have settled. */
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
  // Persist terminal metadata so completed audiobooks survive server restarts
  // and remain downloadable from any device (e.g. phone on LAN/Tailscale).
  store.saveJobMeta(job).catch((err) => {
    console.warn(`[server] failed to save completed job ${job.id}:`, err.message);
  });
  broadcast(job, 'done', {
    completed: job.completed,
    failed: job.failed,
    total: job.sentences.length,
    totalAudioSec: job.totalAudioSec,
  });
  // Close SSE subscribers; client reconnect would be a no-op now.
  for (const res of job.subscribers) { try { res.end(); } catch {} }
  job.subscribers.clear();

  // Pre-assemble MP3 in the background so phone downloads are instant.
  if (job.status === 'done' && capabilities.ffmpeg && job.completed > 0) {
    ensureJobMp3(job, 150).catch((err) => {
      console.warn(`[server] background MP3 assembly for ${job.id} failed:`, err.message);
    });
  }
}

/** Fire-and-forget dispatch of every chunk in a Kokoro job to the hybrid GPU+CPU pool. */
function dispatchKokoroJob(job) {
  for (let i = 0; i < job.sentences.length; i++) {
    const idx = i;
    const chunkPath = join(job.dir, `chunk-${String(idx).padStart(5, '0')}.pcm`);
    submit(job.sentences[idx], job.voice, { priority: false, owner: job.id, outPath: chunkPath })
      .then(async (result) => {
        if (job.cancelled || job.status === 'cancelled') return;

        let dataBytes;
        let sampleRate = result.sampleRate || FAST_SAMPLE_RATE;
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
      .catch((err) => {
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
      });
  }
}

/** Parallel dispatch of every chunk in a Fast (macOS native) job. */
function dispatchFastJob(job) {
  const macVoice = resolveMacVoice(job.voice, capabilities.macVoices);
  const concurrency = Math.min(FAST_WORKERS, job.sentences.length);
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
        if (job.cancelled || job.status === 'cancelled') return;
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
    }
  };

  for (let w = 0; w < concurrency; w++) {
    runWorker().catch((err) => console.error(`[server] fast worker error:`, err));
  }
}

function sanitizeDownloadStem(title) {
  return (
    String(title || 'audio')
      .replace(/\.pdf$/i, '')
      .replace(/[\\/:*?"<>|\r\n]+/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120) || 'audio'
  );
}

/** POST /api/jobs — create and start a background synthesis job. */
app.post('/api/jobs', async (req, res) => {
  const { text, voice = 'af_heart', title = 'Untitled', pdfName, engine = 'auto' } = req.body || {};
  if (!text || typeof text !== 'string') {
    return res.status(400).json({ error: 'Field "text" (string) is required.' });
  }

  const useFast = engine === 'fast' && capabilities.fastTts;
  const resolvedEngine = useFast ? 'fast' : 'kokoro';

  if (resolvedEngine === 'kokoro' && !poolReady() && !mlxWorker?.ready) {
    res.set('Retry-After', '5');
    return res.status(503).json({ error: 'Worker pool is still warming.' });
  }

  const rawSentences = splitSentences(text);
  if (!rawSentences.length) {
    return res.status(400).json({ error: 'No speakable sentences found in text.' });
  }
  const sentences = useFast
    ? packFastChunks(rawSentences, FAST_WORKERS)
    : packJobChunks(rawSentences);

  const id = makeJobId();
  const jobDir = await store.ensureJobDir(id);
  const safeTitle = String(title).slice(0, 200);
  const safePdfName = String(pdfName || (safeTitle.toLowerCase().endsWith('.pdf') ? safeTitle : `${safeTitle}.pdf`)).slice(0, 220);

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
    sentences, // send back so client can display "now reading" without re-splitting
    sampleRate: FAST_SAMPLE_RATE,
    status: job.status,
    createdAt: job.createdAt,
  });
});

/** GET /api/jobs/:id — full summary. Omits PCM (fetched separately or via /download). */
app.get('/api/jobs/:id', (req, res) => {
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
    // Per-index availability — cheap for client to know what's fetchable.
    ready: job.state.map((s) => s === 'done'),
    errors: job.errors,
    sampleRate: job.sampleRate || FAST_SAMPLE_RATE,
  });
});

/**
 * GET /api/jobs/:id/events — Server-Sent Events stream.
 *
 * Emits `event: progress` on each sentence completion, and `event: done`
 * when the job reaches a terminal state. On reconnect, we immediately
 * replay a synthetic `progress` with the current counters so the client
 * catches up in one round-trip.
 */
app.get('/api/jobs/:id/events', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'job not found' });

  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no', // defeat any reverse-proxy buffering
  });
  res.flushHeaders?.();

  // Immediately replay current state so a late subscriber can backfill
  // any PCM it hasn't fetched yet without waiting for the next event.
  res.write(`event: snapshot\ndata: ${JSON.stringify({
    completed: job.completed,
    failed: job.failed,
    total: job.sentences.length,
    status: job.status,
    ready: job.state.map((s) => s === 'done'),
  })}\n\n`);

  if (job.status === 'done' || job.status === 'error' || job.status === 'cancelled') {
    res.write(`event: done\ndata: ${JSON.stringify({
      completed: job.completed,
      failed: job.failed,
      total: job.sentences.length,
      status: job.status,
    })}\n\n`);
    res.end();
    return;
  }

  // Heartbeat comment every 20s — keeps reverse proxies + the browser
  // from closing the connection as idle.
  const hb = setInterval(() => { try { res.write(`: ping\n\n`); } catch {} }, 20_000);
  hb.unref?.();

  job.subscribers.add(res);
  req.on('close', () => {
    clearInterval(hb);
    job.subscribers.delete(res);
  });
});

/**
 * GET /api/jobs/:id/pcm/:idx — raw Float32 PCM for one finished chunk.
 * Backed by disk so large books never hold gigabytes in server RAM.
 */
app.get('/api/jobs/:id/pcm/:idx', async (req, res) => {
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

/**
 * GET /api/jobs/:id/download?format=mp3|wav&inline=1 — assemble and stream the
 * complete audiobook directly from disk. Zero browser IndexedDB bloat, zero
 * browser OOM, native ffmpeg MP3 encoding (~100–300× real-time), and HTTP Range
 * support for MP3 streaming/resumable downloads on mobile.
 */
app.get('/api/jobs/:id/download', async (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'job not found' });
  if (job.status !== 'done') {
    return res.status(409).json({ error: `Job is ${job.status}, not ready for download.` });
  }

  const readyChunks = job.chunks.filter(Boolean);
  const requestedFormat = String(req.query.format || (capabilities.ffmpeg || job.mp3Path ? 'mp3' : 'wav')).toLowerCase();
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

    // Streaming WAV directly from chunk files — zero intermediate file, zero RAM spike.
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

/** DELETE /api/jobs/:id — cancel + remove + free persisted files. */
app.delete('/api/jobs/:id', async (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'job not found' });
  job.cancelled = true;
  job.status = 'cancelled';
  job.finishedAt = Date.now();
  try { job.abortController?.abort(); } catch {}
  const dropped = cancelQueued(job.id);
  broadcast(job, 'done', {
    completed: job.completed,
    failed: job.failed,
    total: job.sentences.length,
    status: 'cancelled',
  });
  for (const r of job.subscribers) { try { r.end(); } catch {} }
  job.subscribers.clear();
  jobs.delete(job.id);
  await store.deleteJobDir(job.id);
  console.log(`[server] job ${job.id} deleted (dropped ${dropped} queued chunks)`);
  res.json({ ok: true });
});

/** GET /api/jobs — list all active & persisted jobs so other devices stay in sync. */
app.get('/api/jobs', (_req, res) => {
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

/* ---------------------------------------------------------------- */
/* Shared Library (persisted on disk for Mac ↔ Phone sync)             */
/* ---------------------------------------------------------------- */
app.get('/api/library', async (_req, res) => {
  try {
    const result = await store.listLibrary();
    res.json(result);
  } catch (err) {
    console.error('[server] GET /api/library error:', err);
    res.status(500).json({ error: 'Failed to list library' });
  }
});

app.get('/api/library/:id', async (req, res) => {
  if (!isValidId(req.params.id)) {
    return res.status(400).json({ error: 'Invalid document id' });
  }
  try {
    const doc = await store.getLibraryDoc(req.params.id);
    if (!doc) return res.status(404).json({ error: 'Document not found' });
    res.json(doc);
  } catch (err) {
    console.error('[server] GET /api/library/:id error:', err);
    res.status(500).json({ error: 'Failed to read document' });
  }
});

app.put('/api/library/:id', async (req, res) => {
  if (!isValidId(req.params.id)) {
    return res.status(400).json({ error: 'Invalid document id' });
  }
  const body = req.body || {};
  if (!body.name || !Array.isArray(body.textChunks)) {
    return res.status(400).json({ error: 'Fields "name" and "textChunks" (array) are required.' });
  }
  try {
    const saved = await store.putLibraryDoc({ ...body, id: req.params.id });
    res.json(saved);
  } catch (err) {
    console.error('[server] PUT /api/library/:id error:', err);
    res.status(500).json({ error: 'Failed to save document' });
  }
});

app.patch('/api/library/:id/progress', async (req, res) => {
  if (!isValidId(req.params.id)) {
    return res.status(400).json({ error: 'Invalid document id' });
  }
  const { lastReadIndex, updatedAt } = req.body || {};
  if (typeof lastReadIndex !== 'number' || !Number.isFinite(lastReadIndex)) {
    return res.status(400).json({ error: 'Field "lastReadIndex" (number) is required.' });
  }
  try {
    const updated = await store.updateLibraryProgress(req.params.id, lastReadIndex, updatedAt);
    if (!updated) return res.status(404).json({ error: 'Document not found' });
    res.json(updated);
  } catch (err) {
    console.error('[server] PATCH /api/library/:id/progress error:', err);
    res.status(500).json({ error: 'Failed to update reading progress' });
  }
});

app.delete('/api/library/:id', async (req, res) => {
  if (!isValidId(req.params.id)) {
    return res.status(400).json({ error: 'Invalid document id' });
  }
  try {
    await store.deleteLibraryDoc(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    console.error('[server] DELETE /api/library/:id error:', err);
    res.status(500).json({ error: 'Failed to delete document' });
  }
});

// Unknown /api/* routes always return JSON 404 (never fall through to SPA HTML).
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'API route not found' });
});

/* ---------------------------------------------------------------- */
/* Voice enumeration                                                   */
/* ---------------------------------------------------------------- */
/**
 * The worker file doesn't expose its `ttsInstance.voices` map back to
 * the parent, and we don't want to load kokoro-js in the parent just
 * to list voice names. Instead: on first worker ready, piggyback a
 * throwaway generate to get the voice list. Simpler: hardcode the 28
 * voices we ship .bin files for — they're the full v1.0 roster and
 * won't change without a deliberate upgrade.
 */
const SHIPPED_VOICES = [
  'af_heart', 'af_alloy', 'af_aoede', 'af_bella', 'af_jessica', 'af_kore',
  'af_nicole', 'af_nova', 'af_river', 'af_sarah', 'af_sky',
  'am_adam', 'am_echo', 'am_eric', 'am_fenrir', 'am_liam', 'am_michael',
  'am_onyx', 'am_puck', 'am_santa',
  'bf_alice', 'bf_emma', 'bf_isabella', 'bf_lily',
  'bm_daniel', 'bm_fable', 'bm_george', 'bm_lewis',
];
for (const v of SHIPPED_VOICES) activeVoiceSet.add(v);

/* ---------------------------------------------------------------- */
/* Boot                                                                */
/* ---------------------------------------------------------------- */
process.on('uncaughtException', (err) => console.error(`[server] uncaughtException:`, err));
process.on('unhandledRejection', (err) => console.error(`[server] unhandledRejection:`, err));

await preflight();
capabilities = await detectCapabilities();
await store.init();
const restoredJobs = await store.loadPersistedJobs();
for (const j of restoredJobs) jobs.set(j.id, j);
console.log(
  `[server] data=${store.root} restoredJobs=${restoredJobs.length} ` +
  `fast-tts=${capabilities.fastTts ? `enabled (${FAST_WORKERS} workers)` : 'unavailable'} ` +
  `ffmpeg=${capabilities.ffmpeg ? capabilities.ffmpegPath : 'unavailable'}`,
);

// Single-origin serving: if the built frontend exists in ../dist, serve it
// alongside /api/* so phones on LAN or Tailscale only need one URL & port.
const distDir = resolve(__dirname, '../dist');
let servingStaticDist = false;
try {
  await access(join(distDir, 'index.html'));
  servingStaticDist = true;
  app.use(
    express.static(distDir, {
      setHeaders(res, filePath) {
        if (/(?:sw\.js|registerSW\.js|manifest\.json|manifest\.webmanifest|index\.html)$/.test(filePath)) {
          res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
        } else if (filePath.includes(`${join(distDir, 'assets')}`) || filePath.includes(`${join(distDir, 'ort')}`)) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          if (filePath.includes(`${join(distDir, 'ort')}`)) {
            res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
          }
        }
      },
    }),
  );
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api')) return next();
    res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
    res.sendFile(join(distDir, 'index.html'));
  });
} catch {
  // No dist/ build present (pure dev-API mode) — Vite serves the frontend.
}

for (let i = 0; i < WORKER_COUNT; i++) spawnWorker();
maybeSpawnMlxWorker().catch((err) => console.warn('[server] MLX worker init skipped:', err.message));
app.listen(PORT, () => {
  const lanIp = getLanIp();
  console.log(`[server] listening on http://localhost:${PORT}`);
  if (servingStaticDist) {
    console.log(`[server] serving built app (dist/) on http://localhost:${PORT}`);
    if (lanIp) console.log(`[server] phone / LAN URL → http://${lanIp}:${PORT}`);
  }
});
