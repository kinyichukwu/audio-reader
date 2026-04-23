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

import { KokoroTTS } from 'kokoro-js';
import { env } from '@huggingface/transformers';

env.allowRemoteModels = false;
env.cacheDir = '../public/models';
env.backends.onnx.wasm.numThreads = 1;

const MODEL_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX';
const DTYPE = process.env.DTYPE || 'q8';

let tts = null;

async function boot() {
    tts = await KokoroTTS.from_pretrained(MODEL_ID, { dtype: DTYPE });
    process.send({ type: 'ready', pid: process.pid });
}

process.on('message', async (msg) => {
    if (!tts) {
        process.send({ id: msg.id, ok: false, error: 'worker not ready' });
        return;
    }
    const { id, text, voice } = msg;
    try {
        const out = await tts.generate(text, { voice });
        // IPC uses JSON — serialize the Float32Array as a plain number[].
        // Array.from() is the simplest path; for ~100k samples it's fast
        // enough that the ORT compute dwarfs it.
        process.send({
            id,
            ok: true,
            pcm: Array.from(out.audio),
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
