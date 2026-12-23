/**
 * src/ingest.ts — Plain-text and web article URL document ingestion.
 */

import { apiUrl, isJsonResponse } from './api';
import type { DocumentRecord } from './library';
import { splitDocumentText } from './pdf';

interface IngestUrlResponse {
  title?: string;
  byline?: string | null;
  siteName?: string | null;
  url?: string;
  paragraphs?: string[];
  excerpt?: string;
}

function buildDocumentFromParagraphs(
  title: string,
  paragraphs: string[],
  sourceType: 'text' | 'url',
  sourceUrl?: string,
): DocumentRecord {
  const textChunks: string[] = [];
  const paragraphBreaks: number[] = [];

  for (const para of paragraphs) {
    const normalized = para.replace(/\s+/g, ' ').trim();
    if (!normalized) continue;
    const sentences = splitDocumentText(normalized);
    if (sentences.length === 0) continue;

    paragraphBreaks.push(textChunks.length);
    textChunks.push(...sentences);
  }

  if (textChunks.length === 0) {
    throw new Error('No speakable sentences found in text.');
  }

  const now = Date.now();
  return {
    id: `doc-${now}-${Math.random().toString(36).slice(2, 8)}`,
    name: title.trim() || (sourceType === 'url' ? 'Web Article' : 'Pasted Text'),
    textChunks,
    thumbnail: '',
    lastReadIndex: 0,
    totalSentences: textChunks.length,
    addedAt: now,
    updatedAt: now,
    paragraphBreaks,
    sourceType,
    ...(sourceUrl ? { sourceUrl } : {}),
  };
}

/**
 * Create a DocumentRecord from raw pasted text, splitting paragraphs on
 * blank lines (falling back to single newlines) and sentences via `splitDocumentText`.
 */
export function createDocumentFromText(
  title: string,
  rawText: string,
  sourceType: 'text' | 'url' = 'text',
  sourceUrl?: string,
): DocumentRecord {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error('Please paste some text to import.');
  }

  let paragraphs = trimmed
    .split(/\r?\n\s*\r?\n/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);

  if (paragraphs.length <= 1 && /\r?\n/.test(trimmed)) {
    const singleLineParagraphs = trimmed
      .split(/\r?\n/)
      .map((p) => p.trim())
      .filter((p) => p.length > 0);
    if (singleLineParagraphs.length > 1) {
      paragraphs = singleLineParagraphs;
    }
  }

  return buildDocumentFromParagraphs(title, paragraphs, sourceType, sourceUrl);
}

/**
 * Fetch and extract a readable article from a URL via the local Node server
 * (`POST /api/ingest-url`), converting extracted paragraphs into a DocumentRecord.
 */
export async function ingestArticleUrl(url: string): Promise<DocumentRecord> {
  const trimmedUrl = url.trim();
  if (!trimmedUrl) {
    throw new Error('Please enter an article URL.');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmedUrl);
  } catch {
    throw new Error('Please enter a valid http:// or https:// URL.');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http:// and https:// URLs are supported.');
  }

  const res = await fetch(apiUrl('/api/ingest-url'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: parsed.toString() }),
  });

  if (!isJsonResponse(res)) {
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (!res.ok && contentType.includes('application/json')) {
      const errBody = (await res.json().catch(() => null)) as { error?: string } | null;
      throw new Error(errBody?.error || `Failed to fetch article (HTTP ${res.status}).`);
    }
    if (contentType.includes('text/html') || res.status === 404) {
      throw new Error(
        'URL extraction requires the local Node server. On static deployments, please copy the article text and use Paste Text instead.',
      );
    }
    throw new Error(`Failed to fetch article (HTTP ${res.status}).`);
  }

  const data = (await res.json()) as IngestUrlResponse;
  const paragraphs = Array.isArray(data.paragraphs) ? data.paragraphs : [];
  if (paragraphs.length === 0) {
    throw new Error('Could not extract readable article text from URL.');
  }

  const title = (data.title || '').trim() || parsed.hostname;
  const finalUrl = (data.url || '').trim() || parsed.toString();
  return buildDocumentFromParagraphs(title, paragraphs, 'url', finalUrl);
}
