/** Chapter-aware job packing and continuous AAC audiobook encoding. */
import { rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pcmBlocks, runFfmpeg } from './encoder.js';
import { splitSentences } from './text.js';

export const DEFAULT_GAP_MS = 150;

function label(value) {
  return String(value ?? '').replace(/[\x00-\x1f\x7f\s]+/g, ' ').trim().slice(0, 300);
}

function bookTitle(job) {
  return label(job.title).replace(/\.(pdf|epub)$/i, '') || 'Audiobook';
}

/**
 * Offsets refer to the original submitted string, before server whitespace
 * normalization. Pack each chapter separately so a boundary always falls on
 * an actual audio sample, even if the preceding heading has no punctuation.
 */
export function packAudiobook(text, chapters, pack) {
  const markers = new Map();
  if (Array.isArray(chapters)) {
    for (const ch of chapters.slice(0, 10000)) {
      const at = ch?.startOffset;
      if (!Number.isInteger(at) || at < 0 || at >= text.length || markers.has(at)) continue;
      if (at && !/\s/.test(text[at - 1]) && !/\s/.test(text[at])) continue;
      markers.set(at, label(ch.title) || 'Chapter ' + (markers.size + 1));
    }
  }
  if (!markers.has(0)) markers.set(0, markers.size ? 'Opening' : '');
  const offsets = [...markers.keys()].sort((a, b) => a - b);
  const sentences = [];
  const chapterStarts = [];
  for (const [i, at] of offsets.entries()) {
    const pieces = splitSentences(text.slice(at, offsets[i + 1]));
    if (!pieces.length) continue;
    const title = markers.get(at);
    if (title) chapterStarts.push({ title, chunkIndex: sentences.length });
    for (const chunk of pack(pieces)) sentences.push(chunk);
  }
  return { sentences, chapterStarts };
}

/** Use only bounded inline thumbnails. Never pass a client path or URL to ffmpeg. */
export function decodeCover(dataUrl) {
  if (typeof dataUrl !== 'string' || dataUrl.length > 1400000) return null;
  const match = /^data:image\/(jpeg|png);base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
  if (!match) return null;
  const data = Buffer.from(match[2], 'base64');
  if (data.length > 1024 * 1024 || data.length < 24) return null;
  if (match[1] === 'jpeg') {
    if (data.readUIntBE(0, 3) !== 0xffd8ff || data.readUInt16BE(data.length - 2) !== 0xffd9) return null;
  } else if (data.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') return null;
  return { type: match[1], data };
}

/** Accumulate whole samples and round only at chapter boundaries to avoid drift. */
export function chapterTimeline(job, mp3Padding = [], gapMs = DEFAULT_GAP_MS) {
  if (job.status !== 'done' || job.failed) return [];
  const starts = job.chapterStarts?.length ? job.chapterStarts : [{ title: bookTitle(job), chunkIndex: 0 }];
  const chapters = [];
  const sampleRate = job.chunks[0]?.sampleRate || job.sampleRate;
  const gap = Math.round(gapMs * sampleRate / 1000);
  let elapsed = 0;
  const padding = new Map(mp3Padding.map(({ chunkIndex, samples }) => [chunkIndex, samples]));
  for (const [i, chunk] of job.chunks.entries()) {
    // Older jobs may have retained only the final MP3.
    if (!chunk) return job.chapters || [];
    elapsed += padding.get(i) || 0;
    const marker = starts[chapters.length];
    if (marker?.chunkIndex === i) {
      chapters.push({ title: marker.title, startMs: Math.round(elapsed * 1000 / sampleRate) });
    }
    elapsed += chunk.dataBytes / 2;
    if (i < job.chunks.length - 1) elapsed += gap;
  }
  const duration = Math.round(elapsed * 1000 / sampleRate);
  return chapters.map((ch, i) => ({ ...ch, endMs: chapters[i + 1]?.startMs ?? duration }));
}

function metadata(job) {
  const escape = (s) => label(s).replace(/[\\=;#]/g, '\\$&');
  const title = escape(bookTitle(job));
  const lines = [';FFMETADATA1', 'title=' + title, 'album=' + title, 'genre=Audiobook', 'media_type=2'];
  const chapters = (!job.chunks.every(Boolean) && job.mp3Chapters) || job.chapters || chapterTimeline(job);
  for (const ch of chapters) {
    lines.push('[CHAPTER]', 'TIMEBASE=1/1000', 'START=' + ch.startMs, 'END=' + ch.endMs, 'title=' + escape(ch.title));
  }
  return lines.join('\n') + '\n';
}

/**
 * One continuous encode avoids introducing codec delay at chapter boundaries.
 * Use original PCM whenever possible. Old jobs with only an MP3 can still export.
 */
export async function assembleM4b(job, ffmpegPath, onProgress) {
  const output = join(job.dir, 'output.m4b');
  const temp = output + '.tmp';
  const meta = join(job.dir, 'chapters.ffmeta');
  const fromPcm = job.chunks.length > 0 && job.chunks.every(Boolean);
  if (!fromPcm && !job.mp3Path) throw new Error('Audio chunks unavailable. Regenerate this book.');
  const sampleRate = job.chunks[0]?.sampleRate || job.sampleRate;
  const cover = job.coverType === 'jpeg' || job.coverType === 'png' ? job.coverType : null;
  const args = [
    ...(fromPcm ? ['-f', 's16le', '-ar', String(sampleRate), '-ac', '1', '-i', 'pipe:0']
      : ['-f', 'mp3', '-i', job.mp3Path]),
    '-f', 'ffmetadata', '-i', meta,
    ...(cover ? ['-f', cover + '_pipe', '-i', join(job.dir, 'cover.' + cover)] : []),
    '-map', '0:a:0', '-map_metadata', '1', '-map_chapters', '1',
    ...(cover ? ['-map', '2:v:0', '-c:v', 'copy', '-disposition:v:0', 'attached_pic'] : []),
    '-c:a', 'aac', '-aac_coder', 'fast', '-b:a', '64k', '-movflags', '+faststart', '-f', 'ipod', temp,
  ];

  try {
    await writeFile(meta, metadata(job), 'utf8');
    const signal = job.abortController?.signal;
    const duration = job.totalAudioSec + Math.max(0, job.chunks.length - 1) * DEFAULT_GAP_MS / 1000;
    const gap = Math.round(DEFAULT_GAP_MS * sampleRate / 1000);
    await runFfmpeg(ffmpegPath, args, {
      signal,
      pcm: fromPcm ? pcmBlocks(job.chunks, sampleRate, gap) : null,
      onTime: (seconds) => { if (duration > 0) onProgress?.(Math.min(0.99, seconds / duration)); },
    });
    if (!(await stat(temp)).size) throw new Error('ffmpeg produced an empty M4B.');
    signal?.throwIfAborted();
    await rename(temp, output);
    return output;
  } finally {
    await Promise.all([meta, temp].map((path) => unlink(path).catch(() => {})));
  }
}
