/**
 * server/fast-tts.js — High-speed macOS native TTS + ffmpeg disk-backed assembly.
 *
 * Why this exists:
 *   Kokoro-82M via onnxruntime-node CPU runs at ~2.2× real-time per core
 *   (~12–15× across a 10-core Apple M4). A 350-page book (~10 hours of audio)
 *   takes 40–60 minutes on CPU ONNX.
 *
 *   macOS's built-in Speech Synthesis (`/usr/bin/say`) parallelized across all
 *   CPU cores with large chunks (~4,500 chars) + native `ffmpeg` assembly
 *   synthesizes a full 10-hour book in ~30–60 seconds with near-zero RAM usage.
 */

import { execFile, spawn } from 'node:child_process';
import { access, mkdtemp, open, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { promisify } from 'node:util';
import { join } from 'node:path';
import os from 'node:os';
import { pcmBlocks, runFfmpeg } from './encoder.js';
import { boundSentences } from './text.js';

const execFileAsync = promisify(execFile);

export const FAST_SAMPLE_RATE = 24000;

let cachedCapabilities = null;

/**
 * Detect whether fast macOS native TTS (`/usr/bin/say`) and `ffmpeg` are
 * available on this host. Result is cached for the lifetime of the process.
 */
export async function detectCapabilities() {
  if (cachedCapabilities) return cachedCapabilities;

  let hasSay = false;
  let macVoices = [];
  if (process.platform === 'darwin') {
    try {
      await access('/usr/bin/say', fsConstants.X_OK);
      const { stdout } = await execFileAsync('/usr/bin/say', ['-v', '?'], {
        timeout: 5000,
        maxBuffer: 2 * 1024 * 1024,
      });
      // Lines look like: "Samantha            en_US    # Hello! My name is Samantha."
      for (const line of stdout.split('\n')) {
        const m = line.match(/^(.+?)\s+([a-z]{2}_[A-Z]{2})\s+#/);
        if (m) {
          macVoices.push({ name: m[1].trim(), locale: m[2] });
        }
      }
      hasSay = macVoices.length > 0;
    } catch {
      hasSay = false;
    }
  }

  let ffmpegPath = null;
  for (const candidate of ['ffmpeg', '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg']) {
    try {
      await execFileAsync(candidate, ['-version'], { timeout: 3000 });
      ffmpegPath = candidate;
      break;
    } catch {
      // try next
    }
  }

  cachedCapabilities = {
    fastTts: hasSay,
    ffmpeg: ffmpegPath !== null,
    ffmpegPath,
    macVoices,
  };
  return cachedCapabilities;
}

/**
 * Map a Kokoro voice ID (e.g. 'af_heart', 'am_michael', 'bf_emma', 'bm_fable')
 * to the best available macOS English voice installed on this machine.
 */
export function resolveMacVoice(kokoroVoiceId, installedVoices = []) {
  // Newer macOS versions list e.g. "Daniel (English (UK))". Match the
  // preferred short name, passing the exact installed name back to say.
  const names = new Map();
  for (const { name, locale } of installedVoices) {
    if (locale && !locale.startsWith('en_')) continue;
    names.set(name, name);
    const alias = name.replace(/ \(English(?: \([^)]+\))?\)$/i, '');
    if (!names.has(alias)) names.set(alias, name);
  }
  const pick = (candidates) => names.get(candidates.find((c) => names.has(c)));

  const prefix = String(kokoroVoiceId || 'af_heart').slice(0, 2);

  if (prefix === 'bm') {
    return (
      pick(['Daniel (Enhanced)', 'Oliver (Enhanced)', 'Jamie (Premium)', 'Daniel', 'Arthur']) ||
      pick(['Alex', 'Samantha']) ||
      'Samantha'
    );
  }
  if (prefix === 'bf') {
    return (
      pick(['Serena (Enhanced)', 'Stephanie (Enhanced)', 'Kate (Enhanced)', 'Serena', 'Kate', 'Martha', 'Daniel']) ||
      pick(['Samantha']) ||
      'Samantha'
    );
  }
  if (prefix === 'am') {
    return (
      pick(['Evan (Enhanced)', 'Nathan (Enhanced)', 'Alex', 'Aaron', 'Daniel', 'Fred']) ||
      pick(['Samantha']) ||
      'Samantha'
    );
  }
  // Default: 'af' (American female)
  return (
    pick(['Ava (Premium)', 'Zoe (Premium)', 'Samantha (Enhanced)', 'Allison (Enhanced)', 'Samantha', 'Victoria', 'Karen']) ||
    installedVoices.find((v) => v.locale === 'en_US')?.name ||
    installedVoices.find((v) => v.locale.startsWith('en_'))?.name ||
    'Samantha'
  );
}

/**
 * Pack sentences into large chunks tuned for fast parallel synthesis.
 * - For a 550k-char book on 10 workers → ~120 chunks of ~4,500 chars each.
 * - For shorter docs → scales down so all workers stay utilized.
 */
export function packFastChunks(sentences, workerCount = 8, maxChars = 4500) {
  maxChars = Math.max(400, Math.floor(maxChars) || 4500);
  sentences = boundSentences(sentences, maxChars);
  if (sentences.length <= 1) return sentences;
  const totalChars = sentences.reduce((sum, s) => sum + s.length + 1, 0);
  // Target at least 2× workerCount chunks so work distributes evenly across cores.
  const targetChars = Math.max(
    400,
    Math.min(maxChars, Math.ceil(totalChars / Math.max(1, workerCount * 2))),
  );

  const chunks = [];
  let buf = '';
  for (const s of sentences) {
    if (!buf) {
      buf = s;
    } else if (buf.length + 1 + s.length <= targetChars) {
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
 * Parse a RIFF/WAVE file header to locate the exact `data` chunk offset & size.
 * macOS `say` / CoreAudio inserts a ~4 KB `FLLR` alignment chunk before `data`,
 * so assuming a fixed 44-byte header would corrupt the PCM stream.
 */
export async function parseWavDataRange(wavPath) {
  const fh = await open(wavPath, 'r');
  try {
    const stat = await fh.stat();
    const readLen = Math.min(stat.size, 16384);
    const buf = Buffer.alloc(readLen);
    await fh.read(buf, 0, readLen, 0);

    if (readLen < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
      throw new Error(`Invalid WAV file: ${wavPath}`);
    }

    let sampleRate = FAST_SAMPLE_RATE;
    let offset = 12;
    while (offset + 8 <= readLen) {
      const id = buf.toString('ascii', offset, offset + 4);
      const size = buf.readUInt32LE(offset + 4);
      const bodyStart = offset + 8;

      if (id === 'fmt ' && bodyStart + 8 <= readLen) {
        sampleRate = buf.readUInt32LE(bodyStart + 4);
      } else if (id === 'data') {
        const actualBytes = Math.min(size, Math.max(0, stat.size - bodyStart));
        return { dataOffset: bodyStart, dataBytes: actualBytes, sampleRate };
      }

      // RIFF chunks are word-aligned (padded to even byte boundary)
      offset = bodyStart + size + (size % 2);
    }

    throw new Error(`No data chunk found in WAV file: ${wavPath}`);
  } finally {
    await fh.close();
  }
}

/**
 * Synthesize one text chunk using macOS `/usr/bin/say` into a 24 kHz 16-bit
 * mono PCM WAV file on disk.
 */
export async function synthesizeMacChunk(text, macVoice, outWavPath, signal, speed = 1) {
  const txtPath = `${outWavPath}.txt`;
  const tmpWavPath = `${outWavPath}.tmp.wav`;
  await writeFile(txtPath, text, 'utf8');

  const clampedSpeed = Math.max(0.5, Math.min(2.5, Number(speed) || 1));
  const sayArgs = ['-v', macVoice];
  if (Math.abs(clampedSpeed - 1) > 0.02) {
    // macOS `say` default rate is ~180 WPM; scale linearly with user speed.
    sayArgs.push('-r', String(Math.round(180 * clampedSpeed)));
  }
  sayArgs.push(
    '--file-format=WAVE',
    `--data-format=LEI16@${FAST_SAMPLE_RATE}`,
    '-o', tmpWavPath,
    '-f', txtPath,
  );

  let renamed = false;
  try {
    await new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error('cancelled'));
        return;
      }

      const child = spawn(
        '/usr/bin/say',
        sayArgs,
        { stdio: ['ignore', 'ignore', 'pipe'] },
      );

      let stderr = '';
      child.stderr?.on('data', (d) => { stderr += d.toString(); });

      const onAbort = () => {
        try { child.kill('SIGTERM'); } catch {}
        reject(new Error('cancelled'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      child.on('error', (err) => {
        signal?.removeEventListener('abort', onAbort);
        reject(err);
      });
      child.on('exit', (code) => {
        signal?.removeEventListener('abort', onAbort);
        if (code === 0) resolve();
        else reject(new Error(`say exited ${code}: ${stderr.trim() || 'unknown error'}`));
      });
    });

    const { dataOffset, dataBytes, sampleRate } = await parseWavDataRange(tmpWavPath);
    if (dataBytes === 0) {
      throw new Error('macOS speech synthesis produced empty audio (check Speech Synthesis permissions)');
    }
    if (signal?.aborted) {
      throw new Error('cancelled');
    }
    await rename(tmpWavPath, outWavPath);
    renamed = true;
    const durationSec = dataBytes / 2 / sampleRate;
    return { wavPath: outWavPath, dataOffset, dataBytes, sampleRate, durationSec };
  } finally {
    await unlink(txtPath).catch(() => {});
    if (!renamed) {
      await unlink(tmpWavPath).catch(() => {});
    }
  }
}

/** Build a standard 44-byte 16-bit mono PCM WAV header. */
export function buildWavHeader(dataBytes, sampleRate = FAST_SAMPLE_RATE) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  // Clamp to uint32 max for very large (>4 GB) WAV files
  header.writeUInt32LE(Math.min(0xffffffff, 36 + dataBytes), 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28); // byteRate
  header.writeUInt16LE(2, 32); // blockAlign
  header.writeUInt16LE(16, 34); // bitsPerSample
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(Math.min(0xffffffff, dataBytes), 40);
  return header;
}

const IS_LITTLE_ENDIAN = os.endianness() === 'LE';

/** Convert a Float32Array [-1, 1] into a 16-bit signed LE PCM Buffer. */
export function float32ToInt16Buffer(float32) {
  const len = float32.length;
  if (IS_LITTLE_ENDIAN) {
    const int16 = new Int16Array(len);
    for (let i = 0; i < len; i++) {
      let s = float32[i];
      if (s > 1) s = 1;
      else if (s < -1) s = -1;
      int16[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
    }
    return Buffer.from(int16.buffer, int16.byteOffset, int16.byteLength);
  }
  const buf = Buffer.allocUnsafe(len * 2);
  for (let i = 0; i < len; i++) {
    let s = float32[i];
    if (s > 1) s = 1;
    else if (s < -1) s = -1;
    buf.writeInt16LE(s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff), i * 2);
  }
  return buf;
}

/** Convert a 16-bit signed LE PCM Buffer back into a Float32Array. */
export function int16BufferToFloat32(buf) {
  const count = Math.floor(buf.byteLength / 2);
  const out = new Float32Array(count);
  const inv = 1 / 0x8000;
  if (IS_LITTLE_ENDIAN && (buf.byteOffset & 1) === 0) {
    const int16 = new Int16Array(buf.buffer, buf.byteOffset, count);
    for (let i = 0; i < count; i++) {
      out[i] = int16[i] * inv;
    }
    return out;
  }
  for (let i = 0; i < count; i++) {
    out[i] = buf.readInt16LE(i * 2) * inv;
  }
  return out;
}

/**
 * Stream-copy concat preserves encoder padding at internal boundaries.
 * Read the frame count in each completed libmp3lame Info/Xing tag to locate
 * the next slice without decoding the book or requiring ffprobe.
 */
async function slicePadding(path, sampleRate, originalSamples) {
  const fh = await open(path, 'r');
  try {
    const header = Buffer.alloc(4096);
    const { bytesRead } = await fh.read(header, 0, header.length, 0);
    const at = Math.max(header.indexOf('Info'), header.indexOf('Xing'));
    if (at < 0 || at + 12 > bytesRead || !(header.readUInt32BE(at + 4) & 1)) return 0;
    const frames = header.readUInt32BE(at + 8);
    const samples = frames * (sampleRate <= 24000 ? 576 : 1152) - originalSamples;
    return samples > 0 && samples < 4096 ? samples : 0;
  } finally {
    await fh.close();
  }
}

/**
 * As each contiguous slice finishes synthesis, encode it in the background.
 * Only one low-priority process runs per book until synthesis ends. The final
 * pass then encodes remaining slices in parallel, including any failed early
 * attempt. A fresh scratch directory prevents stale reuse on resume/retry.
 */
export function createMp3Encoder({
  ffmpegPath, jobDir, chunks, sampleRate = FAST_SAMPLE_RATE, silenceMs = 150,
  bitRate = '96k', outMp3Path, onPadding, progressive = false,
}) {
  const controller = new AbortController();
  const { signal } = controller;
  const gap = Math.max(0, Math.round(silenceMs * sampleRate / 1000));
  const workers = chunks.length >= 8 ? Math.min(8, Math.max(2, os.cpus().length || 4)) : 1;
  const slices = [];
  for (let i = 0, start = 0; i < workers; i++) {
    // Leave a smaller tail when most of the work can overlap synthesis.
    const fraction = (i + 1) / workers;
    const end = Math.round(chunks.length * (progressive ? 1 - (1 - fraction) ** 1.5 : fraction));
    if (end > start) {
      const pending = chunks.slice(start, end).filter((chunk) => !chunk).length;
      slices.push({ start, end, pending, file: 'part-' + i + '.mp3' });
      start = end;
    }
  }

  let scratch, active, finalTask;
  const getDir = () => scratch ??= mkdtemp(join(jobDir, '_mp3-'));
  const cleanup = async () => {
    const dir = await scratch?.catch(() => null);
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
  };

  async function encode(slice, background) {
    signal.throwIfAborted();
    const dir = await getDir();
    const file = join(dir, slice.file);
    const audio = chunks.slice(slice.start, slice.end);
    await runFfmpeg(ffmpegPath, [
      '-f', 's16le', '-ar', String(sampleRate), '-ac', '1', '-i', 'pipe:0',
      '-c:a', 'libmp3lame', '-b:a', bitRate, file,
    ], { signal, background, pcm: pcmBlocks(audio, sampleRate, gap, slice.end < chunks.length) });
    if (!(await stat(file)).size) throw new Error('ffmpeg produced an empty MP3 slice.');
    if (onPadding && slice.end < chunks.length) {
      const original = audio.reduce((n, chunk) => n + chunk.dataBytes / 2 + gap, 0);
      slice.padding = await slicePadding(file, sampleRate, original).catch(() => 0);
    }
    return true;
  }

  function pump() {
    if (!progressive || signal.aborted || finalTask || active) return;
    const next = slices.find((s) => !s.pending && !s.task);
    if (!next) return;
    next.task = active = encode(next, true).catch(() => false).finally(() => {
      active = null;
      pump();
    });
  }
  pump(); // Already complete slices on resume can start immediately.

  function chunkReady(index) {
    if (!progressive) return;
    const slice = slices.find((s) => s.end > index);
    if (slice && --slice.pending === 0) pump();
  }

  async function finalize() {
    try {
      if (!ffmpegPath || !chunks.length || !chunks.every(Boolean)) throw new Error('Missing ffmpeg or audio chunks.');
      const results = await Promise.allSettled(slices.map(async (slice) => {
        if (!(await slice.task)) await encode(slice, false);
      }));
      const failure = results.find((res) => res.status === 'rejected');
      if (failure) throw failure.reason;
      signal.throwIfAborted();
      const dir = await getDir();
      let file = join(dir, slices[0].file);
      if (slices.length > 1) {
        file = join(dir, 'output.mp3');
        const list = join(dir, 'concat.txt');
        await writeFile(list, slices.map((s) => 'file ' + s.file + '\n').join(''));
        await runFfmpeg(ffmpegPath, ['-f', 'concat', '-i', list, '-c', 'copy', file], { signal });
        if (!(await stat(file)).size) throw new Error('ffmpeg produced an empty MP3.');
      }
      signal.throwIfAborted();
      await rename(file, outMp3Path);
      if (slices.length > 1) {
        onPadding?.(slices.slice(0, -1).map((s) => ({ chunkIndex: s.end, samples: s.padding })));
      }
      return outMp3Path;
    } finally {
      await cleanup();
    }
  }

  return {
    chunkReady,
    finish: () => finalTask ??= finalize(),
    async cancel() {
      controller.abort();
      if (finalTask) return finalTask.catch(() => {});
      await active;
      await cleanup();
    },
  };
}

export async function assembleMp3WithFfmpeg(options) {
  return createMp3Encoder(options).finish();
}
