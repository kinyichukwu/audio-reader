/**
 * server/worker-pool.js — Hybrid Kokoro TTS worker pool.
 *
 * Manages:
 *   • N forked Node CPU ONNX workers (child_process.fork with V8 structured
 *     clone IPC — avoids ORT's worker_threads HandleScope crash and cluster's
 *     macOS socket-passing mutex abort).
 *   • Optional Apple Silicon Metal GPU worker (server/mlx-worker.py) when
 *     server/.venv/bin/python is installed, preferred for disk-backed bulk jobs.
 *   • Separate priority (interactive /api/generate & /api/stream) and bulk
 *     (background /api/jobs) queues with owner-based cancellation.
 */

import { fork, spawn } from 'node:child_process';
import { access } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { FAST_SAMPLE_RATE } from './fast-tts.js';
import { SERVER_DIR } from './config.js';
import { clampSpeed } from './text.js';

export function createWorkerPool({ workerCount, dtype, ortThreads, disableMlx = false }) {
  const workers = [];
  const idle = [];
  let mlxWorker = null;
  const priorityQueue = [];
  const bulkQueue = [];
  let nextTaskId = 1;

  function drainQueue() {
    // Prefer Metal GPU MLX worker for disk-backed bulk tasks when idle.
    if (mlxWorker && mlxWorker.ready && !mlxWorker.busy && bulkQueue.length) {
      const idx = bulkQueue.findIndex((j) => Boolean(j.outPath));
      if (idx >= 0) {
        const [job] = bulkQueue.splice(idx, 1);
        mlxWorker.busy = true;
        mlxWorker.pending = { id: job.id, resolve: job.resolve, reject: job.reject };
        mlxWorker.child.stdin.write(
          JSON.stringify({
            id: job.id,
            text: job.text,
            voice: job.voice,
            speed: job.speed,
            outPath: job.outPath,
          }) + '\n',
        );
      }
    }

    while (idle.length && (priorityQueue.length || bulkQueue.length)) {
      const slot = idle.shift();
      const job = priorityQueue.length ? priorityQueue.shift() : bulkQueue.shift();
      slot.pending = { id: job.id, resolve: job.resolve, reject: job.reject };
      slot.child.send({ id: job.id, text: job.text, voice: job.voice, speed: job.speed });
    }
  }

  async function maybeSpawnMlxWorker() {
    if (disableMlx) return;
    const pyBin = resolve(SERVER_DIR, '.venv/bin/python');
    const scriptPath = resolve(SERVER_DIR, 'mlx-worker.py');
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
    const state = { child, ready: false, busy: false, pending: null };
    mlxWorker = state;

    const rl = createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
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
    const child = fork(resolve(SERVER_DIR, 'tts-worker.js'), [], {
      env: { ...process.env, DTYPE: dtype, ORT_THREADS: String(ortThreads) },
      serialization: 'advanced',
    });
    const state = { child, ready: false, pending: null };
    workers.push(state);

    child.on('message', (msg) => {
      if (msg.type === 'ready') {
        state.ready = true;
        idle.push(state);
        console.log(`[server] worker ${msg.pid} ready (${idle.length}/${workerCount})`);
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

  function submit(text, voice, { priority = false, owner = null, outPath = null, speed = 1 } = {}) {
    return new Promise((resolvePromise, rejectPromise) => {
      const target = priority ? priorityQueue : bulkQueue;
      target.push({
        id: nextTaskId++,
        text,
        voice,
        speed: clampSpeed(speed, 1),
        owner,
        outPath,
        resolve: resolvePromise,
        reject: rejectPromise,
      });
      drainQueue();
    });
  }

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

  function nextOwnerTag(prefix) {
    return `${prefix}-${nextTaskId++}`;
  }

  function isCpuReady() {
    return workers.length > 0 && workers.every((w) => w.ready);
  }

  function isMlxReady() {
    return Boolean(mlxWorker?.ready);
  }

  function isKokoroReady() {
    return isCpuReady() || isMlxReady();
  }

  function start() {
    for (let i = 0; i < workerCount; i++) spawnWorker();
    maybeSpawnMlxWorker().catch((err) =>
      console.warn('[server] MLX worker init skipped:', err.message),
    );
  }

  return {
    start,
    submit,
    cancelQueued,
    nextOwnerTag,
    isCpuReady,
    isMlxReady,
    isKokoroReady,
  };
}
