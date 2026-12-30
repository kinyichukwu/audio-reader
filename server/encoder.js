/** Bounded, cancellable audio input shared by MP3 and M4B exporters. */
import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import os from 'node:os';
import { pipeline } from 'node:stream/promises';

/** Skip any WAV header including CoreAudio's FLLR padding. */
export async function* pcmBlocks(chunks, sampleRate, gapSamples, trailingGap = false) {
  const gap = Buffer.alloc(gapSamples * 2);
  for (const [i, chunk] of chunks.entries()) {
    if ((chunk.sampleRate && chunk.sampleRate !== sampleRate) || !chunk.dataBytes || chunk.dataBytes % 2) {
      throw new Error('Invalid audio chunk ' + (i + 1));
    }
    const start = chunk.dataOffset || 0;
    const file = createReadStream(chunk.path, {
      start, end: start + chunk.dataBytes - 1, highWaterMark: 256 * 1024,
    });
    yield* file;
    if (file.bytesRead !== chunk.dataBytes) throw new Error('Incomplete audio chunk ' + (i + 1));
    if (gapSamples && (trailingGap || i < chunks.length - 1)) yield gap;
  }
}

/** Always wait for both ffmpeg and its input stream before cleanup or rename. */
export async function runFfmpeg(ffmpegPath, args, { signal, pcm, onTime, background } = {}) {
  signal?.throwIfAborted();
  const child = spawn(ffmpegPath, [
    '-y', '-nostdin', '-v', 'error', ...(onTime ? ['-progress', 'pipe:1'] : []), ...args,
  ], { signal, stdio: [pcm ? 'pipe' : 'ignore', onTime ? 'pipe' : 'ignore', 'pipe'] });
  if (background && child.pid) {
    // Synthesis and live playback take precedence over speculative encoding.
    try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {}
  }
  let stderr = '';
  child.stderr.on('data', (buf) => { stderr = (stderr + buf).slice(-500); });
  child.stdout?.on('data', (buf) => {
    const time = buf.toString().match(/out_time_us=(\d+)/);
    if (time) onTime(Number(time[1]) / 1e6);
  });
  const finished = new Promise((resolve, reject) => {
    let failure;
    child.once('error', (err) => { failure = err; });
    child.once('close', (code) => {
      if (failure) reject(failure);
      else if (code !== 0) reject(new Error('ffmpeg failed: ' + stderr.trim()));
      else resolve();
    });
  });
  const audio = pcm ? pipeline(pcm, child.stdin, { signal }) : null;
  const [result, input] = await Promise.allSettled([finished, audio]);
  if (result.status === 'rejected') throw result.reason;
  if (input.status === 'rejected') throw input.reason;
}
