#!/usr/bin/env python3
"""
server/mlx-worker.py — Persistent Apple Silicon Metal GPU Kokoro-82M worker.

Runs alongside the Node ONNX CPU workers so Kokoro synthesis uses BOTH the
Apple Silicon Metal GPU (via mlx-audio) AND the CPU cores simultaneously,
roughly doubling real Kokoro throughput on Apple M-series Macs.

Protocol (JSON lines over stdin/stdout):
  Out on boot: {"type": "ready", "pid": 12345}
  In:          {"id": 1, "text": "...", "voice": "af_heart", "outPath": "/path/to/chunk.pcm"}
  Out:         {"id": 1, "ok": true, "sampleRate": 24000, "dataBytes": 96000, "durationSec": 2.0}
               {"id": 1, "ok": false, "error": "..."}
"""

import json
import os
import sys
import warnings

warnings.filterwarnings("ignore")

# Keep HuggingFace / tqdm quiet on stdout so stdout stays strictly JSON lines.
os.environ.setdefault("HF_HUB_DISABLE_PROGRESS_BARS", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

import mlx.core as mx
import numpy as np
from mlx_audio.tts.utils import load_model

MODEL_ID = os.environ.get("MLX_KOKORO_MODEL", "mlx-community/Kokoro-82M-bf16")
SAMPLE_RATE = 24000


def emit(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def lang_for_voice(voice: str) -> str:
    if voice and voice.startswith(("bf_", "bm_")):
        return "b"
    return "a"


def float32_to_int16_bytes(audio: np.ndarray) -> bytes:
    clipped = np.clip(audio, -1.0, 1.0)
    int16 = np.where(clipped < 0, clipped * 32768.0, clipped * 32767.0).astype("<i2")
    return int16.tobytes()


def main() -> None:
    # Redirect any library prints during load to stderr so stdout stays pure JSON.
    real_stdout = sys.stdout
    sys.stdout = sys.stderr
    try:
        model = load_model(MODEL_ID)
        # Warm up Metal shaders once at boot
        for _ in model.generate(text="Ready.", voice="af_heart", speed=1.0, lang_code="a"):
            pass
        mx.clear_cache()
    finally:
        sys.stdout = real_stdout

    emit({"type": "ready", "pid": os.getpid()})

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception as e:
            emit({"id": -1, "ok": False, "error": f"invalid json: {e}"})
            continue

        req_id = req.get("id")
        text = req.get("text", "")
        voice = req.get("voice", "af_heart")
        out_path = req.get("outPath")
        try:
            speed = max(0.5, min(2.5, float(req.get("speed", 1.0))))
        except (TypeError, ValueError):
            speed = 1.0

        try:
            parts = []
            sys.stdout = sys.stderr
            try:
                for res in model.generate(
                    text=text,
                    voice=voice,
                    speed=speed,
                    lang_code=lang_for_voice(voice),
                ):
                    arr = np.asarray(res.audio, dtype=np.float32).reshape(-1)
                    if arr.size > 0:
                        parts.append(arr)
                mx.clear_cache()
            finally:
                sys.stdout = real_stdout

            audio = np.concatenate(parts) if parts else np.zeros(0, dtype=np.float32)
            pcm_bytes = float32_to_int16_bytes(audio)

            if out_path:
                tmp_path = out_path + ".tmp"
                with open(tmp_path, "wb") as f:
                    f.write(pcm_bytes)
                os.replace(tmp_path, out_path)

            emit(
                {
                    "id": req_id,
                    "ok": True,
                    "sampleRate": SAMPLE_RATE,
                    "dataBytes": len(pcm_bytes),
                    "durationSec": len(audio) / SAMPLE_RATE,
                }
            )
        except Exception as e:
            emit({"id": req_id, "ok": False, "error": str(e)})


if __name__ == "__main__":
    main()
