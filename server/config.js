/**
 * server/config.js — Environment configuration, paths, voice roster, LAN IP
 * discovery, P-core detection, and offline model weight preflight check.
 */

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';

export const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
export const MODELS_DIR = resolve(SERVER_DIR, '../public/models');
export const DIST_DIR = resolve(SERVER_DIR, '../dist');
export const DATA_DIR = process.env.DATA_DIR || resolve(SERVER_DIR, 'data');

export const PORT = Number(process.env.PORT || 3101);
export const MODEL_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX';
export const DTYPE = process.env.DTYPE || 'q8';

const CPU_COUNT = os.cpus().length || 4;

/**
 * On Apple Silicon Macs, return the number of performance cores (P-cores)
 * so CPU ONNX workers don't create slow E-core stragglers or saturate unified
 * memory bandwidth while MLX Metal GPU runs. Falls back to logical CPU count.
 */
function detectPerfCoreCount() {
  if (process.platform === 'darwin') {
    try {
      const out = execFileSync('sysctl', ['-n', 'hw.perflevel0.physicalcpu'], {
        encoding: 'utf8',
        timeout: 1000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      const n = Number(out);
      if (Number.isInteger(n) && n > 0) return n;
    } catch {
      // Non-Apple-Silicon Mac or sysctl unavailable
    }
  }
  return CPU_COUNT;
}

export const PERF_CORE_COUNT = detectPerfCoreCount();
export const DISABLE_MLX = process.env.DISABLE_MLX === '1';
export const HAS_MLX_ENV =
  !DISABLE_MLX &&
  existsSync(resolve(SERVER_DIR, '.venv/bin/python')) &&
  existsSync(resolve(SERVER_DIR, 'mlx-worker.py'));

// Explicit WORKER_COUNT (including "0" for pure MLX GPU mode) always wins.
// Otherwise, when MLX Metal GPU is present, cap CPU workers to P-cores so they
// complement the GPU instead of contending on unified memory bandwidth.
export const WORKER_COUNT =
  process.env.WORKER_COUNT !== undefined && process.env.WORKER_COUNT !== ''
    ? Math.max(0, Number(process.env.WORKER_COUNT))
    : HAS_MLX_ENV
      ? Math.min(8, Math.max(1, PERF_CORE_COUNT))
      : Math.min(10, Math.max(1, CPU_COUNT));

// 1 ORT thread per worker prevents N workers from oversubscribing cores.
export const ORT_THREADS = Math.max(1, Number(process.env.ORT_THREADS || 1));
// ~420 chars keeps chunks safely under Kokoro's 510-phoneme limit while cutting
// per-call launch & phonemization overhead by ~25% vs 320.
export const JOB_CHUNK_CHARS = Math.max(80, Number(process.env.JOB_CHUNK_CHARS || 420));
export const FAST_WORKERS = Math.max(
  1,
  Number(process.env.FAST_WORKERS || Math.min(10, Math.max(2, CPU_COUNT))),
);
// Two waves keep the next batch phonemizing during Metal inference. Setting
// MLX_BATCH_SIZE=0 selects the original single-request mlx-audio model call.
function boundedInteger(name, fallback, min, max) {
  const n = Number(process.env[name] || fallback);
  return Number.isInteger(n) ? Math.max(min, Math.min(max, n)) : fallback;
}
export const MLX_BATCH_SIZE = boundedInteger('MLX_BATCH_SIZE', 2, 0, 4);
export const MLX_INFLIGHT = boundedInteger('MLX_INFLIGHT', Math.max(2, 2 * MLX_BATCH_SIZE), 1, 16);

export const SHIPPED_VOICES = [
  'af_heart', 'af_alloy', 'af_aoede', 'af_bella', 'af_jessica', 'af_kore',
  'af_nicole', 'af_nova', 'af_river', 'af_sarah', 'af_sky',
  'am_adam', 'am_echo', 'am_eric', 'am_fenrir', 'am_liam', 'am_michael',
  'am_onyx', 'am_puck', 'am_santa',
  'bf_alice', 'bf_emma', 'bf_isabella', 'bf_lily',
  'bm_daniel', 'bm_fable', 'bm_george', 'bm_lewis',
];

/** Return the first non-loopback IPv4 address on this machine, or null. */
export function getLanIp() {
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const iface of ifaces[name] || []) {
      if (iface.family === 'IPv4' && !iface.internal) return iface.address;
    }
  }
  return null;
}

/** Verify Kokoro model weights exist on disk before spawning workers. */
export async function preflight() {
  const onnxName = `model${DTYPE === 'fp32' ? '' : `_${DTYPE === 'q8' ? 'quantized' : DTYPE}`}.onnx`;
  const must = [
    resolve(MODELS_DIR, MODEL_ID, 'config.json'),
    resolve(MODELS_DIR, MODEL_ID, 'tokenizer.json'),
    resolve(MODELS_DIR, MODEL_ID, 'onnx', onnxName),
    resolve(MODELS_DIR, MODEL_ID, 'voices/af_heart.bin'),
  ];
  const missing = [];
  for (const p of must) {
    try {
      await access(p);
    } catch {
      missing.push(p);
    }
  }
  if (missing.length) {
    console.error(`[server] model weights missing:`);
    for (const p of missing) console.error(`  ${p}`);
    console.error(`[server] Fresh clone? Run: git lfs install && git lfs pull`);
    process.exit(1);
  }
}
