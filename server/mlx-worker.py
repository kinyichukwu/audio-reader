#!/usr/bin/env python3
"""
server/mlx-worker.py — Persistent 3-stage pipelined Apple Silicon Metal GPU
Kokoro-82M worker.

Why we call KokoroPipeline + model(...) directly instead of model.generate():
  mlx_audio's Model.generate() clears `pipeline.voices = {}` on EVERY call
  (re-reading voice embeddings from disk on every chunk), runs unnecessary
  timestamp alignment, and forces `mx.clear_cache()` after every segment.

Thread-safety architecture (ALL MLX / Metal calls live exclusively on the
main thread):
  Stage 1 (Producer thread, pure CPU): reads JSONL stdin, splits segments,
          runs g2p + en_tokenize → pushes phoneme chunks to `phonemized_q`.
  Stage 2 (Main thread, Metal GPU): loads cached voice pack, runs Kokoro
          length-bucketed forward passes, converts to float32 numpy → pushes
          to `write_q`. Live requests skip queued batches.
          Flushes Metal cache periodically (or when idle), never per chunk.
  Stage 3 (Writer thread, pure CPU + I/O): converts float32→int16, writes
          atomically to disk (or base64-encodes for interactive replies),
          and emits JSON lines on stdout.

Protocol (JSON lines over stdin/stdout):
  Out on boot: {"type": "ready", "pid": 12345}
  In:          {"id": 1, "text": "...", "voice": "af_heart", "speed": 1.0, "outPath": "/path/to/chunk.pcm" | null}
  Out (disk):  {"id": 1, "ok": true, "writtenToDisk": true, "sampleRate": 24000, "dataBytes": 96000, "durationSec": 2.0}
  Out (live):  {"id": 1, "ok": true, "writtenToDisk": false, "sampleRate": 24000, "dataBytes": 96000, "durationSec": 2.0, "pcmInt16B64": "..."}
               {"id": 1, "ok": false, "error": "..."}
"""

import base64
import json
from importlib.metadata import version
import os
import queue
import re
import sys
import threading
import warnings

warnings.filterwarnings("ignore")

# Keep HuggingFace / tqdm quiet on stdout so stdout stays strictly JSON lines.
os.environ.setdefault("HF_HUB_DISABLE_PROGRESS_BARS", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

import mlx.core as mx
import numpy as np
from mlx_audio.tts.utils import load_model

# Default stays bf16 because it is cached offline locally. Set
# MLX_KOKORO_MODEL=mlx-community/Kokoro-82M-8bit for lower memory bandwidth.
MODEL_ID = os.environ.get("MLX_KOKORO_MODEL", "mlx-community/Kokoro-82M-bf16")
SAMPLE_RATE = 24000
CLEAR_CACHE_EVERY = max(1, int(os.environ.get("MLX_CLEAR_CACHE_EVERY", "32")))
SPLIT_RE = re.compile(r"\n+")


def lang_for_voice(voice: str) -> str:
    if voice and voice.startswith(("bf_", "bm_")):
        return "b"
    return "a"


def float32_to_int16_bytes(audio: np.ndarray) -> bytes:
    clipped = np.clip(audio, -1.0, 1.0)
    int16 = np.where(clipped < 0, clipped * 32768.0, clipped * 32767.0).astype("<i2")
    return int16.tobytes()


def phonemize_text(pipeline, text: str) -> list:
    """Pure-CPU phonemization & tokenization (safe on producer thread)."""
    cleaned = str(text or "").strip()
    if not cleaned:
        return []
    segments = SPLIT_RE.split(cleaned)
    phoneme_chunks = []
    for seg in segments:
        seg = seg.strip()
        if not seg:
            continue
        _, tokens = pipeline.g2p(seg)
        for _, ps, _ in pipeline.en_tokenize(tokens):
            if not ps:
                continue
            phoneme_chunks.extend(ps[i:i + 510] for i in range(0, len(ps), 510))
    return phoneme_chunks


def load_acceleration():
    """Only enable the adapter for the model and layer layout verified locally."""
    try:
        size = min(4, max(0, int(os.environ.get("MLX_BATCH_SIZE", "2"))))
        if size and MODEL_ID == "mlx-community/Kokoro-82M-bf16":
            if version("mlx-audio") == "0.6.12":
                from mlx_batch import synthesize
                return size, synthesize
            print("[mlx-worker] Using stock inference for this mlx-audio version", file=sys.stderr)
    except Exception as exc:
        print(f"[mlx-worker] Using stock inference: {exc}", file=sys.stderr)
    return 0, None


def speed_of(req):
    try:
        return max(0.5, min(2.5, float(req.get("speed", 1.0))))
    except (TypeError, ValueError):
        return 1.0


def take_batch(ready, limit):
    """Never wait to fill a batch or put a live reply behind queued book work."""
    for i, (req, _, _) in enumerate(ready):
        if not req.get("outPath"):
            return [ready.pop(i)]

    first = ready.pop(0)
    batch = [first]
    req, parts, _ = first
    if limit <= 1 or not parts or len(parts) != 1:
        return batch

    # Pack similar phoneme counts and approximate frame lengths. Always
    # include the oldest bulk item so an unusual length can't be starved.
    length = len(parts[0])
    for item in ready.copy():
        other, chunks, _ = item
        if not chunks or len(chunks) != 1:
            continue
        ratio = len(chunks[0]) / length
        frame_ratio = ratio * speed_of(req) / speed_of(other)
        if 0.75 <= ratio <= 4 / 3 and 0.75 <= frame_ratio <= 4 / 3:
            ready.remove(item)
            batch.append(item)
            if len(batch) == limit:
                break
    return batch


def main() -> None:
    # Redirect any library prints during load/inference to stderr so stdout stays pure JSON.
    real_stdout = sys.stdout
    sys.stdout = sys.stderr
    try:
        model = load_model(MODEL_ID)
        pipelines = {
            "a": model._get_pipeline("a"),
            "b": model._get_pipeline("b"),
        }
        # Pre-warm default voice pack & Metal shaders once at boot.
        warm_pack = pipelines["a"].load_voice("af_heart")
        warm_ps = phonemize_text(pipelines["a"], "Ready.")
        if warm_ps:
            ps = warm_ps[0]
            ref_s = warm_pack[min(len(ps) - 1, warm_pack.shape[0] - 1)]
            _ = model(ps, ref_s, 1.0, return_output=False)
        batch_size, accelerate = load_acceleration()
        if accelerate and warm_ps:
            try:
                accelerate(model, [(ps, ref_s, 1.0)])
            except Exception as exc:
                print(f"[mlx-worker] Acceleration unavailable: {exc}", file=sys.stderr)
                batch_size, accelerate = 0, None
        mx.clear_cache()
    except Exception as e:
        sys.stdout = real_stdout
        print(f"[mlx-worker] fatal boot error: {e}", file=sys.stderr, flush=True)
        sys.exit(1)

    # Restore real stdout only for the writer thread's emit() helper.
    stdout_lock = threading.Lock()

    def emit_safe(obj: dict) -> None:
        line = json.dumps(obj) + "\n"
        with stdout_lock:
            real_stdout.write(line)
            real_stdout.flush()

    phonemized_q: queue.Queue = queue.Queue(maxsize=16)
    write_q: queue.Queue = queue.Queue(maxsize=4)

    def producer_loop() -> None:
        try:
            for raw_line in sys.stdin:
                line = raw_line.strip()
                if not line:
                    continue
                try:
                    req = json.loads(line)
                except Exception as e:
                    phonemized_q.put(({"id": -1}, None, f"invalid json: {e}"))
                    continue

                voice = req.get("voice") or "af_heart"
                lang = lang_for_voice(voice)
                try:
                    ps_chunks = phonemize_text(pipelines[lang], req.get("text", ""))
                    phonemized_q.put((req, ps_chunks, None))
                except Exception as e:
                    phonemized_q.put((req, None, str(e)))
        finally:
            phonemized_q.put(None)

    def writer_loop() -> None:
        while True:
            item = write_q.get()
            if item is None:
                break
            req, parts, err = item
            req_id = req.get("id")
            if err is not None:
                emit_safe({"id": req_id, "ok": False, "error": err})
                continue

            out_path = req.get("outPath")
            try:
                audio = np.concatenate(parts) if parts else np.zeros(0, dtype=np.float32)
                pcm_bytes = float32_to_int16_bytes(audio)
                duration_sec = float(len(audio) / SAMPLE_RATE)

                if out_path:
                    tmp_path = out_path + ".tmp"
                    with open(tmp_path, "wb") as f:
                        f.write(pcm_bytes)
                    os.replace(tmp_path, out_path)
                    emit_safe(
                        {
                            "id": req_id,
                            "ok": True,
                            "writtenToDisk": True,
                            "sampleRate": SAMPLE_RATE,
                            "dataBytes": len(pcm_bytes),
                            "durationSec": duration_sec,
                        }
                    )
                else:
                    emit_safe(
                        {
                            "id": req_id,
                            "ok": True,
                            "writtenToDisk": False,
                            "sampleRate": SAMPLE_RATE,
                            "dataBytes": len(pcm_bytes),
                            "durationSec": duration_sec,
                            "pcmInt16B64": base64.b64encode(pcm_bytes).decode("ascii"),
                        }
                    )
            except Exception as e:
                emit_safe({"id": req_id, "ok": False, "error": str(e)})

    producer = threading.Thread(target=producer_loop, name="mlx-phonemize", daemon=True)
    writer = threading.Thread(target=writer_loop, name="mlx-writer", daemon=True)
    producer.start()
    writer.start()

    emit_safe({"type": "ready", "pid": os.getpid(), "batchSize": batch_size})

    # Stage 2 owns all MLX execution. Keep a bounded lookahead from the
    # producer, including on EOF so the last incomplete batch is delivered.
    ready = []
    eof = False
    chunks_since_clear = 0
    while ready or not eof:
        while not eof and len(ready) < 16:
            try:
                item = phonemized_q.get(block=not ready)
            except queue.Empty:
                break
            if item is None:
                eof = True
            else:
                ready.append(item)
        if not ready:
            break

        batch = take_batch(ready, batch_size)
        prepared = []
        for req, chunks, err in batch:
            if err is not None or not chunks:
                write_q.put((req, [], err))
                continue
            try:
                voice = req.get("voice") or "af_heart"
                pack = pipelines[lang_for_voice(voice)].load_voice(voice)
                entries = [
                    (ps, pack[min(len(ps), pack.shape[0]) - 1], speed_of(req))
                    for ps in chunks
                ]
                prepared.append((req, entries))
            except Exception as exc:
                write_q.put((req, None, str(exc)))

        # The scheduler keeps multipart inputs separate. Process those in
        # order, retaining the original one-response-per-request protocol.
        if accelerate and prepared and len(prepared[0][1]) == 1:
            try:
                rows = [entries[0] for _, entries in prepared]
                audios, _ = accelerate(model, rows)
                for (req, _), audio in zip(prepared, audios, strict=True):
                    write_q.put((req, [audio], None))
                chunks_since_clear += len(rows)
                prepared = []
            except Exception as exc:
                # A failed batch hasn't written any audio. Retry each request
                # independently with the untouched model for this process.
                print(f"[mlx-worker] Falling back to stock inference: {exc}", file=sys.stderr)
                batch_size, accelerate = 0, None
                mx.clear_cache()

        for req, entries in prepared:
            try:
                parts = []
                for ps, ref_s, speed in entries:
                    audio = model(ps, ref_s, speed, return_output=False)
                    parts.append(np.asarray(audio, dtype=np.float32).reshape(-1))
                    chunks_since_clear += 1
                write_q.put((req, parts, None))
            except Exception as exc:
                write_q.put((req, None, str(exc)))

        if chunks_since_clear >= CLEAR_CACHE_EVERY or (
            not ready and phonemized_q.empty() and chunks_since_clear >= 8
        ):
            mx.clear_cache()
            chunks_since_clear = 0

    write_q.put(None)
    writer.join()
    sys.stdout = real_stdout


if __name__ == "__main__":
    main()
