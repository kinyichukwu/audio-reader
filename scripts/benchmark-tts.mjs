#!/usr/bin/env node
/**
 * scripts/benchmark-tts.mjs — Zero-dependency latency & throughput benchmark
 * against a running Auditory Architect server.
 *
 * Usage:
 *   npm run bench
 *   BASE_URL=http://127.0.0.1:3101 npm run bench
 *
 * Compare configurations by restarting the server with different env vars:
 *   WORKER_COUNT=0 npm run dev:api                                        # MLX GPU only
 *   WORKER_COUNT=4 npm run dev:api                                        # P-cores + MLX GPU
 *   WORKER_COUNT=10 npm run dev:api                                       # All cores + MLX GPU
 *   MLX_KOKORO_MODEL=mlx-community/Kokoro-82M-8bit npm run dev:api        # 8-bit MLX weights
 */

const BASE_URL = (process.env.BASE_URL || 'http://127.0.0.1:3101').replace(/\/+$/, '');
const VOICE = process.env.VOICE || 'af_heart';
const SPEED = Number(process.env.SPEED || 1);

const SAMPLE_SENTENCES = [
  'The quick brown fox jumps over the lazy dog near the quiet riverbank.',
  'Modern speech synthesis models run most of their arithmetic inside native C++ and GPU kernels.',
  'Pipelining CPU phonemization alongside Metal execution keeps Apple Silicon graphics cores fed.',
  'Caching voice embeddings in memory avoids redundant disk reads on every single sentence.',
  'Sending sixteen-bit PCM over Wi-Fi cuts mobile network bandwidth directly in half.',
  'Pausing periodically between chapters gives listeners time to reflect on dense technical ideas.',
  'Long-form books benefit enormously from stripping repeated running headers and page numbers.',
  'A local podcast RSS feed lets any phone player sync newly synthesized audiobooks automatically.',
  'Zero-copy streaming parsers avoid quadratic memory copies when reading large binary frames.',
  'Dedicated performance-core worker counts prevent memory bandwidth contention on unified memory chips.',
];

async function checkHealth() {
  const res = await fetch(`${BASE_URL}/api/health`);
  if (!res.ok) throw new Error(`/api/health returned HTTP ${res.status}`);
  return res.json();
}

async function benchInteractive() {
  const times = [];
  let totalAudioSec = 0;
  let totalBytes = 0;
  // Warmup call (excluded from stats)
  await fetch(`${BASE_URL}/api/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'Warmup check.', voice: VOICE, speed: SPEED, format: 'int16' }),
  });

  for (let i = 0; i < 5; i++) {
    const text = SAMPLE_SENTENCES[i];
    const t0 = performance.now();
    const res = await fetch(`${BASE_URL}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, voice: VOICE, speed: SPEED, format: 'int16' }),
    });
    if (!res.ok) throw new Error(`/api/generate failed: HTTP ${res.status}`);
    const buf = await res.arrayBuffer();
    const dt = performance.now() - t0;
    times.push(dt);
    totalBytes += buf.byteLength;
    totalAudioSec += Number(res.headers.get('X-Duration-Seconds') || 0);
  }

  const totalSec = times.reduce((a, b) => a + b, 0) / 1000;
  const avgMs = Math.round(times.reduce((a, b) => a + b, 0) / times.length);
  const rtf = totalSec > 0 ? totalAudioSec / totalSec : 0;
  console.log(`\nInteractive (/api/generate int16, 5 sentences):`);
  console.log(`  avg latency : ${avgMs} ms / sentence (min ${Math.round(Math.min(...times))} ms, max ${Math.round(Math.max(...times))} ms)`);
  console.log(`  audio / wall: ${totalAudioSec.toFixed(1)}s audio in ${totalSec.toFixed(2)}s (${rtf.toFixed(2)}× real-time)`);
  console.log(`  payload size: ${(totalBytes / 1024).toFixed(1)} KB`);
}

async function benchBulkJob() {
  const text = SAMPLE_SENTENCES.join(' ');
  const t0 = performance.now();
  const res = await fetch(`${BASE_URL}/api/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      text,
      voice: VOICE,
      speed: SPEED,
      title: 'Benchmark Sample',
      engine: 'kokoro',
    }),
  });
  if (!res.ok) throw new Error(`/api/jobs failed: HTTP ${res.status}`);
  const created = await res.json();
  const jobId = created.jobId;

  try {
    let summary = created;
    while (summary.status === 'running') {
      await new Promise((r) => setTimeout(r, 100));
      const poll = await fetch(`${BASE_URL}/api/jobs/${jobId}`);
      if (!poll.ok) throw new Error(`poll failed: HTTP ${poll.status}`);
      summary = await poll.json();
    }
    const wallSec = (performance.now() - t0) / 1000;
    const audioSec = Number(summary.totalAudioSec || 0);
    const rtf = wallSec > 0 ? audioSec / wallSec : 0;
    console.log(`\nBulk job (/api/jobs kokoro, ${created.totalSentences} packed chunks):`);
    console.log(`  status      : ${summary.status} (${summary.completed} ok, ${summary.failed} failed)`);
    console.log(`  audio / wall: ${audioSec.toFixed(1)}s audio in ${wallSec.toFixed(2)}s (${rtf.toFixed(2)}× real-time)`);
  } finally {
    await fetch(`${BASE_URL}/api/jobs/${jobId}`, { method: 'DELETE' }).catch(() => {});
  }
}

async function main() {
  console.log(`Benchmarking Auditory Architect server at ${BASE_URL}`);
  let health;
  try {
    health = await checkHealth();
  } catch (err) {
    console.error(`Could not reach ${BASE_URL}/api/health: ${err.message}`);
    console.error(`Start the server first (e.g. \`npm run dev:api\` or \`npm run serve:app\`).`);
    process.exit(1);
  }
  console.log(
    `Server health: kokoroReady=${health.kokoroReady} mlxGpu=${health.mlxGpu} ` +
      `workers=${health.workers} fastTts=${health.fastTts} ffmpeg=${health.ffmpeg} dtype=${health.dtype}`,
  );
  if (!health.kokoroReady) {
    console.error('Kokoro workers are still warming up — retry once ready.');
    process.exit(1);
  }
  await benchInteractive();
  await benchBulkJob();
  console.log('\nDone. Try comparing WORKER_COUNT=0, WORKER_COUNT=4, or MLX_KOKORO_MODEL=mlx-community/Kokoro-82M-8bit.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
