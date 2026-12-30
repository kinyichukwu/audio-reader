"""Offline Metal correctness and throughput check for the optional MLX adapter.

Run server/.venv/bin/python server/benchmark_mlx.py on Apple Silicon after
caching Kokoro-82M-bf16 and its US/UK voices. Timings exclude loading, G2P
and warm-up. The vocoder uses random noise, so compare with matched seeds.
"""

import os
import runpy
from pathlib import Path
from statistics import median
from time import perf_counter

os.environ["HF_HUB_OFFLINE"] = "1"
worker = runpy.run_path(str(Path(__file__).with_name("mlx-worker.py")))

import mlx.core as mx
import numpy as np


def check_scheduler():
    def job(i, length, speed=1, out_path="disk"):
        return {"id": i, "speed": speed, "outPath": out_path}, ["x" * length], None

    queue = [job(1, 90), job(2, 14), job(3, 97, 2), job(4, 95), job(5, 32, 1, None)]

    def take(limit):
        return [req["id"] for req, _, _ in worker["take_batch"](queue, limit)]

    assert take(2) == [5]  # Interactive priority
    assert take(2) == [1, 4]  # Compatible lengths and speeds only
    assert take(0) == [2] and take(1) == [3] and not queue


def main():
    check_scheduler()
    _, synthesize = worker["load_acceleration"]()
    if not synthesize:
        raise RuntimeError("Use the default MLX model, mlx-audio 0.6.12 and MLX_BATCH_SIZE > 0")
    model = worker["load_model"](worker["MODEL_ID"])

    def entry(text, voice, speed):
        pipeline = model._get_pipeline(worker["lang_for_voice"](voice))
        ps, = worker["phonemize_text"](pipeline, text)
        return ps, pipeline.load_voice(voice)[len(ps) - 1], speed

    short = [
        entry("We should leave before dawn.", "af_heart", 0.5),
        entry("The last train leaves at seven.", "bm_fable", 2.5),
    ]
    book = [
        entry(
            "A small boat was waiting for us in the harbour as the early light reached "
            "the water. We packed our things and walked down to the shore to ask the "
            "captain if there was still room on board.",
            "bf_emma", 1.0,
        ),
        entry(
            "By the time we reached the station on the far side of the bay, the town "
            "was awake. Two children were running down the steps, their voices echoing "
            "in the empty street. A dog followed at a distance.",
            "am_michael", 1.15,
        ),
    ]

    def stock(rows):
        outputs = [model(*row, return_output=True) for row in rows]
        return (
            [np.asarray(o.audio).reshape(-1) for o in outputs],
            [np.asarray(o.pred_dur) for o in outputs],
        )

    def compare(rows):
        mx.random.seed(24)
        baseline, reference = stock(rows)
        mx.random.seed(24)
        audio, counts = synthesize(model, rows)
        for i, (samples, durations) in enumerate(zip(baseline, reference)):
            np.testing.assert_array_equal(counts[i, :len(durations)], durations)
            assert not counts[i, len(durations):].any()
            assert samples.size == audio[i].size
            corr = np.corrcoef(samples, audio[i])[0, 1]
            print(f"{len(rows)} row(s), {len(durations)} tokens, seeded correlation {corr:.6f}")
            assert corr > 0.98, "Batched waveform differs from the reference"

    compare(short[:1])
    compare(short)
    compare(short + book[:1])
    compare(short + book)
    compare(book)

    times = {"stock": [], "accelerated": []}
    runs = [("stock", stock), ("accelerated", lambda rows: synthesize(model, rows))]
    for i in range(4):
        for name, fn in runs[::1 if i % 2 == 0 else -1]:
            start = perf_counter()
            audio, _ = fn(book)
            times[name].append(perf_counter() - start)
    seconds = sum(a.size for a in audio) / worker["SAMPLE_RATE"]
    print(f"{seconds:.2f}s of speech, median of four warm passes")
    for name, samples in times.items():
        elapsed = median(samples)
        print(f"{name}: {elapsed:.3f}s ({seconds / elapsed:.2f}x real-time)")


if __name__ == "__main__":
    main()
