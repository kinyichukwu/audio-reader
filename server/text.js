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
 * Pack consecutive short sentences into ~320-char chunks for Kokoro jobs.
 * Keeping chunk 0 as a single sentence preserves instant time-to-first-audio
 * while packing subsequent sentences cuts ONNX invocations by ~3x.
 */
export function packJobChunks(sentences, maxChars = 320) {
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
