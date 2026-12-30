/**
 * server/text.js — Pure text splitting, chunk packing, and filename helpers.
 */

/**
 * Split text into sentences for streaming & background jobs.
 * kokoro-js 1.2.1's own `stream()` drops the final sentence and hangs,
 * so we split deterministically ourselves.
 */
export function splitSentences(text) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .trim()
    .split(/(?<=[.!?])\s+/u)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * OCR text and headings can span pages before the next full stop. Prefer a
 * natural clause or word break and only hard-wrap truly unbroken words.
 */
function splitLongSentence(sentence, limit) {
  const parts = [];
  let start = 0;
  while (sentence.length - start > limit) {
    let end = start + limit;
    const window = sentence.slice(start, end + 1);
    const word = window.lastIndexOf(' ');
    let clause = -1;
    for (const match of window.matchAll(/[,;:–—] /gu)) clause = match.index + 1;
    if (clause >= limit / 2) end = start + clause;
    else if (word > 0) end = start + word;
    else if (/[\uD800-\uDBFF]/.test(sentence[end - 1])) end--;
    parts.push(sentence.slice(start, end));
    start = end + (sentence[end] === ' ' ? 1 : 0);
  }
  if (start < sentence.length) parts.push(sentence.slice(start));
  return parts;
}

export function boundSentences(sentences, limit) {
  return sentences.flatMap((s) => s.length > limit ? splitLongSentence(s, limit) : s);
}

/**
 * Pack consecutive short sentences into ~320-char chunks for Kokoro jobs.
 * Keeping chunk 0 as a single sentence preserves instant time-to-first-audio
 * while packing subsequent sentences cuts ONNX invocations by ~3x.
 */
export function packJobChunks(sentences, maxChars = 320) {
  maxChars = Math.max(2, Math.min(500, Math.floor(maxChars) || 320));
  sentences = boundSentences(sentences, maxChars);
  if (sentences.length <= 1) return sentences;
  const chunks = [sentences[0]];
  let buf = '';
  for (let i = 1; i < sentences.length; i++) {
    const s = sentences[i];
    if (!buf) {
      buf = s;
    } else if (buf.length + 1 + s.length <= maxChars) {
      buf = `${buf} ${s}`;
    } else {
      chunks.push(buf);
      buf = s;
    }
  }
  if (buf) chunks.push(buf);
  return chunks;
}

/** Sanitize a document title into a safe Content-Disposition filename stem. */
export function sanitizeDownloadStem(title) {
  return (
    String(title || 'audio')
      .replace(/\.(pdf|epub)$/i, '')
      .replace(/[\\/:*?"<>|\r\n]+/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120) || 'audio'
  );
}

/** Clamp TTS speech speed to Kokoro's supported [0.5, 2.5] range. */
export function clampSpeed(speed, fallback = 1) {
  const n = Number(speed);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(2.5, Math.max(0.5, n));
}
