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
import { access, open, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { promisify } from 'node:util';
import { join } from 'node:path';
import os from 'node:os';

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
  const names = new Set(installedVoices.map((v) => v.name));
  const pick = (candidates) => candidates.find((c) => names.has(c)) || null;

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

/** Encode a single slice of chunks into an MP3 file. */
async function encodeSliceToMp3({
  ffmpegPath,
  jobDir,
  sliceId,
  chunks,
  sampleRate,
  silenceSamples,
  silenceWavPath,
  bitRate,
  outPath,
  trailingSilence,
}) {
  const allWav = chunks.every((c) => c.format === 'wav');
  if (allWav) {
    const listPath = join(jobDir, `_concat_${sliceId}.txt`);
    const lines = [];
    for (let i = 0; i < chunks.length; i++) {
      lines.push(`file '${chunks[i].path.replace(/'/g, "'\\''")}'`);
      if (silenceWavPath && (i < chunks.length - 1 || trailingSilence)) {
        lines.push(`file '${silenceWavPath.replace(/'/g, "'\\''")}'`);
      }
    }
    await writeFile(listPath, lines.join('\n') + '\n', 'utf8');
    await execFileAsync(
      ffmpegPath,
      [
        '-y',
        '-f', 'concat',
        '-safe', '0',
        '-i', listPath,
        '-ac', '1',
        '-ar', String(sampleRate),
        '-c:a', 'libmp3lame',
        '-b:a', bitRate,
        outPath,
      ],
      { maxBuffer: 10 * 1024 * 1024 },
    );
    return outPath;
  }

  const silenceBuf = silenceSamples > 0 ? Buffer.alloc(silenceSamples * 2) : null;
  await new Promise((resolve, reject) => {
    const ff = spawn(
      ffmpegPath,
      [
        '-y',
        '-f', 's16le',
        '-ar', String(sampleRate),
        '-ac', '1',
        '-i', 'pipe:0',
        '-c:a', 'libmp3lame',
        '-b:a', bitRate,
        outPath,
      ],
      { stdio: ['pipe', 'ignore', 'pipe'] },
    );
    let stderr = '';
    ff.stderr?.on('data', (d) => { stderr += d.toString(); });
    ff.on('error', reject);
    ff.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited ${code}: ${stderr.slice(-400)}`));
    });

    (async () => {
      try {
        for (let i = 0; i < chunks.length; i++) {
          const c = chunks[i];
          const fh = await open(c.path, 'r');
          try {
            const buf = Buffer.allocUnsafe(c.dataBytes);
            await fh.read(buf, 0, c.dataBytes, c.dataOffset || 0);
            if (!ff.stdin.write(buf)) {
              await new Promise((r) => ff.stdin.once('drain', r));
            }
          } finally {
            await fh.close();
          }
          if (silenceBuf && (i < chunks.length - 1 || trailingSilence)) {
            if (!ff.stdin.write(silenceBuf)) {
              await new Promise((r) => ff.stdin.once('drain', r));
            }
          }
        }
        ff.stdin.end();
      } catch (err) {
        ff.kill('SIGTERM');
        reject(err);
      }
    })();
  });
  return outPath;
}

/**
 * Assemble an ordered list of WAV or raw-PCM chunk files into a single MP3
 * using parallel `ffmpeg` workers (since libmp3lame is single-threaded) plus
 * instant `-c copy` concatenation. Encodes a 10-hour book in ~8–12s on M4.
 */
export async function assembleMp3WithFfmpeg({
  ffmpegPath,
  jobDir,
  chunks, // Array<{ path: string, format: 'wav' | 'pcm', dataOffset?: number, dataBytes: number }>
  sampleRate = FAST_SAMPLE_RATE,
  silenceMs = 150,
  bitRate = '96k',
  outMp3Path,
}) {
  if (!ffmpegPath) throw new Error('ffmpeg is not installed');
  if (!chunks.length) throw new Error('No audio chunks to assemble');

  const tmpMp3Path = `${outMp3Path}.tmp.mp3`;
  const silenceSamples = Math.max(0, Math.round((silenceMs / 1000) * sampleRate));
  const allWav = chunks.every((c) => c.format === 'wav');
  let silenceWavPath = null;
  if (allWav && silenceSamples > 0 && chunks.length > 1) {
    silenceWavPath = join(jobDir, '_silence.wav');
    const silenceData = Buffer.alloc(silenceSamples * 2);
    await writeFile(silenceWavPath, Buffer.concat([buildWavHeader(silenceData.length, sampleRate), silenceData]));
  }

  const workers = chunks.length >= 8 ? Math.min(8, Math.max(2, os.cpus().length || 4), chunks.length) : 1;
  const partPaths = [];
  let mp3ListPath = null;
  let renamed = false;

  try {
    if (workers === 1) {
      await encodeSliceToMp3({
        ffmpegPath,
        jobDir,
        sliceId: '0',
        chunks,
        sampleRate,
        silenceSamples,
        silenceWavPath,
        bitRate,
        outPath: tmpMp3Path,
        trailingSilence: false,
      });
    } else {
      // Split into `workers` contiguous slices and encode all slices in parallel.
      const sliceSize = Math.ceil(chunks.length / workers);
      const tasks = [];
      for (let w = 0; w < workers; w++) {
        const start = w * sliceSize;
        const slice = chunks.slice(start, start + sliceSize);
        if (!slice.length) continue;
        const partPath = join(jobDir, `_part_${w}.mp3`);
        partPaths.push(partPath);
        tasks.push(
          encodeSliceToMp3({
            ffmpegPath,
            jobDir,
            sliceId: String(w),
            chunks: slice,
            sampleRate,
            silenceSamples,
            silenceWavPath,
            bitRate,
            outPath: partPath,
            trailingSilence: start + slice.length < chunks.length,
          }),
        );
      }
      await Promise.all(tasks);

      // Instant stream-copy concat of the encoded MP3 slices (~0.2s for 10h).
      mp3ListPath = join(jobDir, '_mp3_concat.txt');
      await writeFile(
        mp3ListPath,
        partPaths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n') + '\n',
        'utf8',
      );
      await execFileAsync(
        ffmpegPath,
        [
          '-y',
          '-f', 'concat',
          '-safe', '0',
          '-i', mp3ListPath,
          '-c', 'copy',
          tmpMp3Path,
        ],
        { maxBuffer: 10 * 1024 * 1024 },
      );
    }

    const st = await stat(tmpMp3Path);
    if (!st.isFile() || st.size <= 0) {
      throw new Error('ffmpeg produced empty MP3 output');
    }
    await rename(tmpMp3Path, outMp3Path);
    renamed = true;
    return outMp3Path;
  } finally {
    await Promise.all([
      ...partPaths.map((p) => unlink(p).catch(() => {})),
      ...(mp3ListPath ? [unlink(mp3ListPath).catch(() => {})] : []),
      ...(silenceWavPath ? [unlink(silenceWavPath).catch(() => {})] : []),
      ...(!renamed ? [unlink(tmpMp3Path).catch(() => {})] : []),
    ]);
  }
}
