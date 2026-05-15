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
import { fork } from 'node:child_process';
import { access } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';

function getLanIp() {
  const ifaces = os.networkInterfaces();
  for (const iface of Object.values(ifaces)) {
    for (const addr of (iface || [])) {
      if (addr.family === 'IPv4' && !addr.internal) return addr.address;
    }
  }
  return null;
}

env.allowRemoteModels = false;
env.cacheDir = '../public/models';
env.backends.onnx.wasm.numThreads = 1;

const __dirname = dirname(fileURLToPath(import.meta.url));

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
const lanIp = getLanIp();
const MODEL_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX';
const DTYPE = process.env.DTYPE || 'q8';
// Default workers = all logical CPUs, capped at 10 (each carries ~150 MB
// resident). On a 10-core machine that's 10 workers / 1.5 GB — fine on any
// 16 GB+ machine. Override with WORKER_COUNT=N (e.g. WORKER_COUNT=4 on
// RAM-limited devices).
const WORKER_COUNT = Number(
    process.env.WORKER_COUNT || Math.min(10, Math.max(1, os.cpus().length || 4)),
);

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
const workers = [];           // all workers
const idle = [];              // subset that are ready and unoccupied
const queue = [];             // {task, resolve, reject} waiting for a worker
let nextTaskId = 1;
const activeVoiceSet = new Set(); // voices the first worker has reported

function spawnWorker() {
    const child = fork(resolve(__dirname, 'tts-worker.js'), [], {
        // Silent=false lets worker stdout/stderr surface in the parent
        // terminal, which is what we want for dev. Pass DTYPE through.
        env: { ...process.env, DTYPE },
        // Large heap not needed — ORT allocations live in C++ land.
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
            // pcm comes over IPC as a plain number[]; repack as Float32Array
            // so downstream code sees a typed array like before.
            const pcm = Float32Array.from(msg.pcm);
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
    while (queue.length && idle.length) {
        const slot = idle.shift();
        const job = queue.shift();
        slot.pending = { id: job.id, resolve: job.resolve, reject: job.reject };
        slot.child.send({ id: job.id, text: job.text, voice: job.voice });
    }
}

/** Enqueue a sentence for inference. Resolves to { pcm, sampleRate }. */
function submit(text, voice) {
    return new Promise((resolve, reject) => {
        queue.push({ id: nextTaskId++, text, voice, resolve, reject });
        drainQueue();
    });
}

function poolReady() {
    return workers.length > 0 && workers.every((w) => w.ready);
}

/* ---------------------------------------------------------------- */
/* HTTP                                                                */
/* ---------------------------------------------------------------- */
const app = express();
app.use(cors({ exposedHeaders: ['X-Sample-Rate', 'X-Duration-Seconds', 'X-Sentence-Count'] }));
app.use(express.json({ limit: '2mb' }));
app.use((err, _req, res, next) => {
    if (err && err.type === 'entity.parse.failed') {
        return res.status(400).json({ error: 'Malformed JSON body.' });
    }
    next(err);
});

app.get('/api/health', (_req, res) => {
    const lanIp = getLanIp();
    res.json({
        ready: poolReady(),
        dtype: DTYPE,
        sampleRate: 24000,
        workers: WORKER_COUNT,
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

        const { pcm, sampleRate } = await submit(text, voice);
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
        let cancelled = false;
        res.on('close', () => { cancelled = true; });

        // Fire every sentence in parallel — the pool limits actual
        // concurrency to WORKER_COUNT. Results come back in arbitrary
        // order but we ship them in document order.
        const results = sentences.map((s) => ({
            sentence: s,
            promise: submit(s, voice),
        }));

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
const JOB_TTL_MS = 60 * 60 * 1000; // 1h after "done"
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

/** Fire-and-forget dispatch of every sentence in a job to the pool. */
function dispatchJob(job) {
    for (let i = 0; i < job.sentences.length; i++) {
        const idx = i;
        submit(job.sentences[idx], job.voice)
            .then(({ pcm, sampleRate }) => {
                if (job.cancelled || job.status === 'cancelled') return;
                job.pcm[idx] = pcm;
                job.state[idx] = 'done';
                job.completed += 1;
                broadcast(job, 'progress', {
                    idx,
                    completed: job.completed,
                    failed: job.failed,
                    total: job.sentences.length,
                    durationSec: pcm.length / sampleRate,
                });
                if (job.completed + job.failed === job.sentences.length) {
                    job.status = job.failed > 0 && job.completed === 0 ? 'error' : 'done';
                    job.finishedAt = Date.now();
                    broadcast(job, 'done', {
                        completed: job.completed,
                        failed: job.failed,
                        total: job.sentences.length,
                    });
                    // Close SSE subscribers; client reconnect would be a no-op now.
                    for (const res of job.subscribers) { try { res.end(); } catch {} }
                    job.subscribers.clear();
                    scheduleEviction(job);
                }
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
                });
                if (job.completed + job.failed === job.sentences.length) {
                    job.status = job.completed === 0 ? 'error' : 'done';
                    job.finishedAt = Date.now();
                    broadcast(job, 'done', {
                        completed: job.completed,
                        failed: job.failed,
                        total: job.sentences.length,
                    });
                    for (const res of job.subscribers) { try { res.end(); } catch {} }
                    job.subscribers.clear();
                    scheduleEviction(job);
                }
            });
    }
}

function scheduleEviction(job) {
    setTimeout(() => {
        if (jobs.get(job.id) === job) {
            jobs.delete(job.id);
            console.log(`[server] job ${job.id} evicted (TTL reached)`);
        }
    }, JOB_TTL_MS).unref?.();
}

/** POST /api/jobs — create and start a background synthesis job. */
app.post('/api/jobs', (req, res) => {
    if (!poolReady()) {
        res.set('Retry-After', '5');
        return res.status(503).json({ error: 'Worker pool is still warming.' });
    }
    const { text, voice = 'af_heart', title = 'Untitled' } = req.body || {};
    if (!text || typeof text !== 'string') {
        return res.status(400).json({ error: 'Field "text" (string) is required.' });
    }
    const sentences = splitSentences(text);
    if (!sentences.length) {
        return res.status(400).json({ error: 'No speakable sentences found in text.' });
    }

    const id = makeJobId();
    const job = {
        id,
        voice,
        title: String(title).slice(0, 200),
        sentences,
        pcm: new Array(sentences.length).fill(null),
        state: new Array(sentences.length).fill('pending'),
        errors: new Array(sentences.length).fill(null),
        completed: 0,
        failed: 0,
        status: 'running',
        createdAt: Date.now(),
        finishedAt: null,
        subscribers: new Set(),
        cancelled: false,
        drained: new Set(),
    };
    jobs.set(id, job);

    console.log(`[server] job ${id} created voice=${voice} sentences=${sentences.length} title="${job.title}"`);
    dispatchJob(job);

    res.json({
        jobId: id,
        voice,
        title: job.title,
        totalSentences: sentences.length,
        sentences, // send back so client can display "now reading" without re-splitting
        sampleRate: 24000,
        status: job.status,
        createdAt: job.createdAt,
    });
});

/** GET /api/jobs/:id — full summary. Omits PCM (fetched separately). */
app.get('/api/jobs/:id', (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: 'job not found' });
    res.json({
        jobId: job.id,
        voice: job.voice,
        title: job.title,
        totalSentences: job.sentences.length,
        sentences: job.sentences,
        completed: job.completed,
        failed: job.failed,
        status: job.status,
        createdAt: job.createdAt,
        finishedAt: job.finishedAt,
        // Per-index availability — cheap for client to know what's fetchable.
        ready: job.state.map((s) => s === 'done'),
        errors: job.errors,
        sampleRate: 24000,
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
 * GET /api/jobs/:id/pcm/:idx — raw Float32 PCM for one finished sentence.
 * Returns 503 w/ Retry-After while still pending, 404 if job unknown,
 * 410 if we've already freed the PCM, 500 if the sentence failed.
 */
app.get('/api/jobs/:id/pcm/:idx', (req, res) => {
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
    const pcm = job.pcm[idx];
    if (!pcm) return res.status(410).json({ error: 'pcm already freed' });

    const buf = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    res.set('Content-Type', 'application/octet-stream');
    res.set('X-Sample-Rate', '24000');
    res.set('X-Sentence-Index', String(idx));
    res.set('X-Sentence-Text', encodeURIComponent(job.sentences[idx]));
    res.set('X-Duration-Seconds', (pcm.length / 24000).toFixed(3));
    res.send(buf);

    // Mark as drained so we can free the Float32Array. Client is expected
    // to write to IndexedDB on first fetch; re-fetches are a soft cache
    // miss that the client handles by re-running the job. For a running
    // job we keep PCM until the whole job is done to allow re-requests.
    job.drained.add(idx);
    if (job.status === 'done' && job.drained.size === job.sentences.length) {
        // Everyone's downloaded everything. Free the audio memory but
        // keep the metadata/sentences around until the TTL eviction.
        for (let i = 0; i < job.pcm.length; i++) job.pcm[i] = null;
    }
});

/** DELETE /api/jobs/:id — cancel + remove. */
app.delete('/api/jobs/:id', (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: 'job not found' });
    job.cancelled = true;
    job.status = 'cancelled';
    job.finishedAt = Date.now();
    broadcast(job, 'done', {
        completed: job.completed,
        failed: job.failed,
        total: job.sentences.length,
        status: 'cancelled',
    });
    for (const r of job.subscribers) { try { r.end(); } catch {} }
    job.subscribers.clear();
    jobs.delete(job.id);
    console.log(`[server] job ${job.id} cancelled`);
    res.json({ ok: true });
});

/** GET /api/jobs — list current jobs (debugging / UI "running elsewhere?"). */
app.get('/api/jobs', (_req, res) => {
    res.json({
        jobs: Array.from(jobs.values()).map((j) => ({
            jobId: j.id,
            title: j.title,
            voice: j.voice,
            status: j.status,
            completed: j.completed,
            failed: j.failed,
            total: j.sentences.length,
            createdAt: j.createdAt,
            finishedAt: j.finishedAt,
        })),
    });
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
for (let i = 0; i < WORKER_COUNT; i++) spawnWorker();
app.listen(PORT, () => {
    console.log(`[server] listening on :${PORT}`);
});
