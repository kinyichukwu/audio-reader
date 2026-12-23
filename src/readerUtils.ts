import type { ChapterInfo } from './types';

export interface ReaderPage {
  pageIndex: number;
  startIndex: number;
  endIndex: number;
  chapterTitle?: string;
}

export const DEFAULT_PAGE_SENTENCE_LIMIT = 120;

/**
 * Find the active chapter containing `sentenceIndex`.
 * When nested chapters overlap, prefers the deepest level (then narrowest span).
 */
export function findActiveChapter(
  chapters: ChapterInfo[] | undefined,
  sentenceIndex: number,
): ChapterInfo | undefined {
  if (!chapters || chapters.length === 0 || sentenceIndex < 0) return undefined;

  let best: ChapterInfo | undefined;
  for (const ch of chapters) {
    if (sentenceIndex >= ch.startIndex && sentenceIndex < ch.endIndex) {
      if (!best) {
        best = ch;
        continue;
      }
      const chLevel = ch.level ?? 0;
      const bestLevel = best.level ?? 0;
      if (
        chLevel > bestLevel ||
        (chLevel === bestLevel && ch.endIndex - ch.startIndex < best.endIndex - best.startIndex)
      ) {
        best = ch;
      }
    }
  }
  return best;
}

/**
 * Partition `[0, totalSentences)` into fixed-size pages (up to `pageLimit` sentences each)
 * annotated with the active chapter title at each page's start.
 */
export function computeReaderPages(
  totalSentences: number,
  chapters?: ChapterInfo[],
  pageLimit: number = DEFAULT_PAGE_SENTENCE_LIMIT,
): ReaderPage[] {
  if (!Number.isFinite(totalSentences) || totalSentences <= 0) return [];

  const total = Math.floor(totalSentences);
  const limit =
    Number.isFinite(pageLimit) && pageLimit >= 1
      ? Math.floor(pageLimit)
      : DEFAULT_PAGE_SENTENCE_LIMIT;

  const pages: ReaderPage[] = [];
  for (let start = 0, pageIndex = 0; start < total; start += limit, pageIndex++) {
    const end = Math.min(total, start + limit);
    const active =
      findActiveChapter(chapters, start) ??
      chapters?.find((ch) => ch.startIndex >= start && ch.startIndex < end);
    pages.push({
      pageIndex,
      startIndex: start,
      endIndex: end,
      ...(active?.title ? { chapterTitle: active.title } : {}),
    });
  }
  return pages;
}

/**
 * Return the `pageIndex` containing `sentenceIndex`, clamped to valid pages.
 */
export function findPageForSentence(pages: ReaderPage[], sentenceIndex: number): number {
  if (pages.length === 0) return 0;
  if (sentenceIndex <= pages[0].startIndex) return pages[0].pageIndex;

  for (const page of pages) {
    if (sentenceIndex >= page.startIndex && sentenceIndex < page.endIndex) {
      return page.pageIndex;
    }
  }

  return pages[pages.length - 1].pageIndex;
}

/**
 * Return all 0-based sentence indices matching `query` (case-insensitive substring).
 */
export function findMatchingSentences(textChunks: string[], query: string): number[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized || textChunks.length === 0) return [];

  const matches: number[] = [];
  for (let i = 0; i < textChunks.length; i++) {
    if (textChunks[i].toLowerCase().includes(normalized)) {
      matches.push(i);
    }
  }
  return matches;
}

/**
 * Group `[startIndex, endIndex)` into contiguous `<p>` paragraph ranges using
 * `paragraphBreaks` (sorted 0-based sentence indices where a paragraph begins).
 */
export function groupPageParagraphs(
  startIndex: number,
  endIndex: number,
  paragraphBreaks?: number[],
): Array<{ start: number; end: number }> {
  if (startIndex >= endIndex) return [];
  if (!paragraphBreaks || paragraphBreaks.length === 0) {
    return [{ start: startIndex, end: endIndex }];
  }

  const innerBreaks = Array.from(
    new Set(
      paragraphBreaks.filter(
        (idx) => Number.isInteger(idx) && idx > startIndex && idx < endIndex,
      ),
    ),
  ).sort((a, b) => a - b);

  if (innerBreaks.length === 0) {
    return [{ start: startIndex, end: endIndex }];
  }

  const ranges: Array<{ start: number; end: number }> = [];
  let cursor = startIndex;
  for (const brk of innerBreaks) {
    ranges.push({ start: cursor, end: brk });
    cursor = brk;
  }
  ranges.push({ start: cursor, end: endIndex });
  return ranges;
}
