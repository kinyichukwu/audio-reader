import { describe, it, expect } from 'vitest';
import {
  computeReaderPages,
  findActiveChapter,
  findMatchingSentences,
  findPageForSentence,
  groupPageParagraphs,
} from '../readerUtils';
import { stepSpeed } from '../hooks/useKeyboardShortcuts';
import type { ChapterInfo } from '../types';

const sampleChapters: ChapterInfo[] = [
  { id: 'ch-1', title: 'Introduction', startIndex: 0, endIndex: 150, level: 0 },
  { id: 'ch-2', title: 'Part Two', startIndex: 150, endIndex: 300, level: 0 },
  { id: 'ch-2-1', title: 'Subsection 2.1', startIndex: 200, endIndex: 260, level: 1 },
];

describe('src/readerUtils.ts & stepSpeed', () => {
  it('computeReaderPages partitions sentences and tags each page with active chapter title', () => {
    const pages = computeReaderPages(250, sampleChapters, 120);
    expect(pages).toEqual([
      { pageIndex: 0, startIndex: 0, endIndex: 120, chapterTitle: 'Introduction' },
      { pageIndex: 1, startIndex: 120, endIndex: 240, chapterTitle: 'Introduction' },
      { pageIndex: 2, startIndex: 240, endIndex: 250, chapterTitle: 'Subsection 2.1' },
    ]);

    expect(computeReaderPages(0, sampleChapters, 120)).toEqual([]);
  });

  it('findPageForSentence locates and clamps sentence indices', () => {
    const pages = computeReaderPages(250, sampleChapters, 120);
    expect(findPageForSentence(pages, -5)).toBe(0);
    expect(findPageForSentence(pages, 119)).toBe(0);
    expect(findPageForSentence(pages, 120)).toBe(1);
    expect(findPageForSentence(pages, 245)).toBe(2);
    expect(findPageForSentence(pages, 999)).toBe(2);
  });

  it('findActiveChapter prefers deepest nested chapter containing sentenceIndex', () => {
    expect(findActiveChapter(sampleChapters, 10)?.title).toBe('Introduction');
    expect(findActiveChapter(sampleChapters, 160)?.title).toBe('Part Two');
    expect(findActiveChapter(sampleChapters, 220)?.title).toBe('Subsection 2.1');
    expect(findActiveChapter(sampleChapters, 500)).toBeUndefined();
  });

  it('findMatchingSentences performs case-insensitive substring matching', () => {
    const chunks = [
      'The quick brown fox.',
      'Jumps over the lazy dog.',
      'Another FOX appears here.',
    ];
    expect(findMatchingSentences(chunks, '  fox  ')).toEqual([0, 2]);
    expect(findMatchingSentences(chunks, '   ')).toEqual([]);
  });

  it('groupPageParagraphs splits page range at inner paragraphBreaks', () => {
    expect(groupPageParagraphs(10, 20, [0, 10, 13, 17, 17, 20, 25])).toEqual([
      { start: 10, end: 13 },
      { start: 13, end: 17 },
      { start: 17, end: 20 },
    ]);

    expect(groupPageParagraphs(0, 5, undefined)).toEqual([{ start: 0, end: 5 }]);
    expect(groupPageParagraphs(5, 5, [5])).toEqual([]);
  });

  it('stepSpeed steps playback rate cleanly and clamps to [0.5, 2.5]', () => {
    expect(stepSpeed(1, 0.25)).toBe(1.25);
    expect(stepSpeed(1.25, -0.25)).toBe(1);
    expect(stepSpeed(2.4, 0.25)).toBe(2.5);
    expect(stepSpeed(0.6, -0.25)).toBe(0.5);
  });
});
