/**
 * server/tts-worker.js — inference worker process.
 *
 * Each worker is a `child_process.fork()` child — a full Node process
 * with its own V8 isolate and its own KokoroTTS (≈85 MB q8 weights).
 * The parent keeps a pool of these and dispatches /api/generate calls
 * round-robin so N sentences synthesize in parallel.
 *
 * Why child_process.fork, NOT worker_threads: onnxruntime-node's native
 * binding crashes with `FATAL ERROR: v8::HandleScope::CreateHandle()
 * Cannot create a handle without a HandleScope` when `Run()` is called
 * from a V8 worker thread. The native code assumes the main-thread
 * HandleScope and there's no way around it from userland. Separate
 * processes each get a fresh main thread.
 *
 * Why NOT cluster: `cluster` forks processes but *also* sets up socket
 * handle sharing across them, and that handle-passing path was what
 * triggered `libc++abi: mutex lock failed: Invalid argument` under
 * onnxruntime-node on macOS arm64. Plain `fork()` without shared
 * listeners is fine.
 *
 * Protocol (over process IPC):
 *   In:  { id, text, voice }                      — run inference
 *   Out: { id, ok: true,  pcm: number[], sampleRate: number }
 *        { id, ok: false, error: string }
 *   Out: { type: 'ready', pid }                    — after model load
 *
 * PCM crosses the IPC boundary as a plain array of numbers (IPC is JSON
 * over a pipe — no ArrayBuffer transfer). For ~5s of 24 kHz mono that's
 * 120 k Float32 samples → ~1.2 MB serialized. That's acceptable; the
 * previous worker_threads design transferred the buffer zero-copy, but
 * ORT's HandleScope bug rules out threads entirely.
 */

import { rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KokoroTTS } from 'kokoro-js';
import { StyleTextToSpeech2Model, AutoTokenizer, env } from '@huggingface/transformers';
import { float32ToInt16Buffer } from './fast-tts.js';
import { clampSpeed } from './text.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

env.allowRemoteModels = false;
env.cacheDir = resolve(__dirname, '../public/models');
env.backends.onnx.wasm.numThreads = 1;

const MODEL_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX';
const DTYPE = process.env.DTYPE || 'q8';
// Default to 1 intra-op thread per worker so N forked workers don't oversubscribe
// the CPU with N × coreCount threads fighting over spinlocks.
const ORT_THREADS = Math.max(1, Number(process.env.ORT_THREADS || 1));

let tts = null;

async function boot() {
    const [model, tokenizer] = await Promise.all([
        StyleTextToSpeech2Model.from_pretrained(MODEL_ID, {
            dtype: DTYPE,
            session_options: {
                intraOpNumThreads: ORT_THREADS,
                interOpNumThreads: 1,
                executionMode: 'sequential',
                graphOptimizationLevel: 'all',
            },
        }),
        AutoTokenizer.from_pretrained(MODEL_ID),
    ]);
    tts = new KokoroTTS(model, tokenizer);
    process.send({ type: 'ready', pid: process.pid });
}

process.on('message', async (msg) => {
    if (!tts) {
        process.send({ id: msg.id, ok: false, error: 'worker not ready' });
        return;
    }
    const { id, text, voice, speed = 1, outPath = null } = msg;
    const resolvedSpeed = clampSpeed(speed, 1);
    try {
        const out = await tts.generate(text, { voice, speed: resolvedSpeed });
        if (outPath) {
            // Convert Float32 → Int16 and write atomically inside the worker
            // process so zero PCM crosses IPC and the Express event loop stays free.
            const int16Buf = float32ToInt16Buffer(out.audio);
            const tmpPath = `${outPath}.tmp`;
            let renamed = false;
            try {
                await writeFile(tmpPath, int16Buf);
                await rename(tmpPath, outPath);
                renamed = true;
            } finally {
                if (!renamed) {
                    await unlink(tmpPath).catch(() => {});
                }
            }
            process.send({
                id,
                ok: true,
                writtenToDisk: true,
                sampleRate: out.sampling_rate,
                dataBytes: int16Buf.byteLength,
                durationSec: out.audio.length / out.sampling_rate,
            });
            return;
        }
        // Forked with serialization: 'advanced' (V8 structured clone), so
        // Float32Array transfers in raw binary with zero JSON float overhead.
        process.send({
            id,
            ok: true,
            pcm: out.audio,
            sampleRate: out.sampling_rate,
        });
    } catch (err) {
        process.send({
            id,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
        });
    }
});

process.on('unhandledRejection', (err) => {
    console.error(`[worker ${process.pid}] unhandledRejection:`, err);
});

boot().catch((err) => {
    console.error(`[worker ${process.pid}] boot failed:`, err);
    process.exit(1);
});
