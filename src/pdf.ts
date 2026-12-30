/**
 * src/pdf.ts — Smart PDF extraction with Y-coordinate cleanup, de-hyphenation,
 * paragraph detection, and outline chapter mapping.
 *
 * Mobile memory discipline: on iOS Safari the tab can be discarded while a
 * large PDF is parsed. We release the raw ArrayBuffer once pdf.js owns it,
 * render a compact cover thumbnail first, extract text in bounded parallel
 * batches calling `page.cleanup()` on every page, and call `pdf.destroy()`
 * before returning.
 */

import * as pdfjsLib from 'pdfjs-dist';
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import type { DocumentRecord } from './library';
import type { ChapterInfo } from './types';
import { recoverScans, type PdfImportOptions } from './pdfOcr';

export interface PdfRawItem {
  str: string;
  x: number;
  y: number; // PDF coordinate (bottom-up) or normalized top-down Y
  width: number;
  height: number;
  hasEOL?: boolean;
}

export interface PdfLine {
  text: string;
  x: number;
  y: number; // Top-down Y coordinate (0 = top of page, pageHeight = bottom)
  width: number;
  height: number;
  pageNumber: number;
}

export interface PdfPageLines {
  pageNumber: number;
  pageHeight: number;
  lines: PdfLine[];
}

export interface PdfOutlineNodeLike {
  title?: string;
  dest?: string | unknown[] | null;
  items?: PdfOutlineNodeLike[];
}

type PdfRefLike = Parameters<PDFDocumentProxy['getPageIndex']>[0];

export interface PdfOutlineDocumentLike {
  numPages?: number;
  getOutline(): Promise<PdfOutlineNodeLike[] | null>;
  getDestination(id: string): Promise<unknown[] | null>;
  getPageIndex(ref: PdfRefLike): Promise<number>;
}

const COMPOUND_SECOND_TOKENS = new Set([
  'and',
  'or',
  'to',
  'of',
  'in',
  'by',
  'for',
  'the',
  'a',
]);

const PAGE_NUMBER_RE = /^(?:page\s*)?\d{1,4}(?:\s*(?:of|\/)\s*\d{1,4})?$/i;
const DASHED_PAGE_NUMBER_RE = /^[-–—]?\s*\d{1,4}\s*[-–—]?$/;
const ROMAN_NUMERAL_RE =
  /^(?=[ivxlcdm]{1,6}$)m{0,3}(?:cm|cd|d?c{0,3})(?:xc|xl|l?x{0,3})(?:ix|iv|v?i{0,3})$/i;
const TERMINAL_PUNCT_RE = /[.!?…"”’]$/;

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = (sorted.length - 1) * Math.min(1, Math.max(0, p));
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

/**
 * Group raw PDF text items into top-down visual lines sorted top-to-bottom,
 * with items inside each line ordered left-to-right.
 */
export function extractLinesFromPageItems(
  items: PdfRawItem[],
  pageHeight: number,
  pageNumber: number,
): PdfLine[] {
  const nonEmpty = items.filter((item) => item.str.length > 0);
  if (nonEmpty.length === 0) return [];

  const positiveHeights = nonEmpty.map((it) => it.height).filter((h) => h > 0);
  const medianHeight = positiveHeights.length > 0 ? percentile(positiveHeights, 0.5) : 12;
  const yTolerance = Math.max(2, medianHeight * 0.45);

  const normalized = nonEmpty
    .map((item) => ({
      ...item,
      topY: pageHeight - item.y,
    }))
    .sort((a, b) => a.topY - b.topY || a.x - b.x);

  interface LineGroup {
    anchorY: number;
    items: Array<PdfRawItem & { topY: number }>;
  }

  const groups: LineGroup[] = [];
  for (const item of normalized) {
    const last = groups[groups.length - 1];
    if (last && Math.abs(item.topY - last.anchorY) <= yTolerance) {
      last.items.push(item);
      last.anchorY =
        last.items.reduce((sum, entry) => sum + entry.topY, 0) / last.items.length;
    } else {
      groups.push({ anchorY: item.topY, items: [item] });
    }
  }

  interface LineBand {
    bandY: number;
    segments: PdfLine[];
  }

  const bands: LineBand[] = [];
  for (const group of groups) {
    group.items.sort((a, b) => a.x - b.x || a.topY - b.topY);
    const groupHeights = group.items.map((it) => it.height).filter((h) => h > 0);
    const lineHeight = groupHeights.length > 0 ? percentile(groupHeights, 0.5) : medianHeight;
    const columnGapThreshold = Math.max(24, lineHeight * 2.2);

    const itemSegments: Array<Array<PdfRawItem & { topY: number }>> = [];
    for (const curr of group.items) {
      const currentSeg = itemSegments[itemSegments.length - 1];
      if (!currentSeg) {
        itemSegments.push([curr]);
        continue;
      }
      const prev = currentSeg[currentSeg.length - 1];
      const gap = curr.x - (prev.x + prev.width);
      if (gap > columnGapThreshold) {
        itemSegments.push([curr]);
      } else {
        currentSeg.push(curr);
      }
    }

    const segments: PdfLine[] = [];
    for (const segItems of itemSegments) {
      let text = '';
      let prev: (PdfRawItem & { topY: number }) | null = null;
      for (const curr of segItems) {
        if (!prev) {
          text = curr.str;
        } else {
          const gap = curr.x - (prev.x + prev.width);
          const needsSpace =
            !prev.str.endsWith(' ') &&
            !curr.str.startsWith(' ') &&
            gap > Math.max(1, lineHeight * 0.18);
          text += needsSpace ? ` ${curr.str}` : curr.str;
        }
        prev = curr;
      }

      const cleaned = text.replace(/[ \t]+/g, ' ').trim();
      if (!cleaned) continue;

      const minX = segItems[0].x;
      const maxRight = Math.max(
        ...segItems.map((it) => it.x + Math.max(0, it.width)),
      );
      const avgY = segItems.reduce((sum, it) => sum + it.topY, 0) / segItems.length;

      segments.push({
        text: cleaned,
        x: minX,
        y: avgY,
        width: Math.max(0, maxRight - minX),
        height: lineHeight,
        pageNumber,
      });
    }

    if (segments.length > 0) {
      const bandY = segments.reduce((sum, seg) => sum + seg.y, 0) / segments.length;
      bands.push({ bandY, segments });
    }
  }

  bands.sort((a, b) => a.bandY - b.bandY);

  // Detect consistent multi-column layout (e.g. >= 2 Y-bands split around a clean gutter)
  const twoColBands = bands.filter((b) => b.segments.length === 2);
  if (twoColBands.length >= 2) {
    const candidateMaxLeft = Math.max(
      ...twoColBands.map((b) => b.segments[0].x + b.segments[0].width),
    );
    const candidateMinRight = Math.min(...twoColBands.map((b) => b.segments[1].x));

    if (candidateMaxLeft < candidateMinRight) {
      const globalGutterX = (candidateMaxLeft + candidateMinRight) / 2;
      const orderedLines: PdfLine[] = [];
      let zoneBands: LineBand[] = [];

      const flushZone = () => {
        if (zoneBands.length === 0) return;
        const zoneSplitBands = zoneBands.filter((b) => b.segments.length === 2);
        const hasThreePlus = zoneBands.some((b) => b.segments.length > 2);
        if (zoneSplitBands.length >= 2 && !hasThreePlus) {
          const zMaxLeft = Math.max(
            ...zoneSplitBands.map((b) => b.segments[0].x + b.segments[0].width),
          );
          const zMinRight = Math.min(...zoneSplitBands.map((b) => b.segments[1].x));
          if (zMaxLeft < zMinRight) {
            const zGutter = (zMaxLeft + zMinRight) / 2;
            const leftCol: PdfLine[] = [];
            const rightCol: PdfLine[] = [];
            for (const zb of zoneBands) {
              for (const seg of zb.segments) {
                if (seg.x + seg.width <= zGutter) {
                  leftCol.push(seg);
                } else {
                  rightCol.push(seg);
                }
              }
            }
            orderedLines.push(...leftCol, ...rightCol);
            zoneBands = [];
            return;
          }
        }
        for (const zb of zoneBands) {
          orderedLines.push(...zb.segments);
        }
        zoneBands = [];
      };

      for (const band of bands) {
        const isSpanningLine =
          band.segments.length === 1 &&
          band.segments[0].x < globalGutterX &&
          band.segments[0].x + band.segments[0].width > globalGutterX;
        if (isSpanningLine) {
          flushZone();
          orderedLines.push(band.segments[0]);
        } else {
          zoneBands.push(band);
        }
      }
      flushZone();
      return orderedLines;
    }
  }

  return bands.flatMap((b) => b.segments);
}

function normalizeBandLine(text: string): string {
  return text.trim().replace(/\s+/g, ' ').replace(/\d+/g, '#').toLowerCase();
}

function isTopBandLine(line: PdfLine, index: number, pageHeight: number): boolean {
  if (pageHeight <= 0) return index === 0;
  return line.y <= pageHeight * 0.12;
}

function isBottomBandLine(
  line: PdfLine,
  index: number,
  totalLines: number,
  pageHeight: number,
): boolean {
  if (pageHeight <= 0) return index === totalLines - 1;
  return line.y >= pageHeight * 0.88;
}

/**
 * Strip repeated headers/footers across pages (when pages.length >= 3)
 * and standalone page-number / roman numeral lines in top/bottom bands.
 */
export function stripHeadersFootersAndPageNumbers(
  pages: PdfPageLines[],
): PdfPageLines[] {
  const repeatedPatterns = new Set<string>();

  if (pages.length >= 3) {
    const patternPages = new Map<string, Set<number>>();
    for (const page of pages) {
      const count = page.lines.length;
      for (let i = 0; i < count; i++) {
        const line = page.lines[i];
        if (
          !isTopBandLine(line, i, page.pageHeight) &&
          !isBottomBandLine(line, i, count, page.pageHeight)
        ) {
          continue;
        }
        const norm = normalizeBandLine(line.text);
        if (!norm) continue;
        let seen = patternPages.get(norm);
        if (!seen) {
          seen = new Set<number>();
          patternPages.set(norm, seen);
        }
        seen.add(page.pageNumber);
      }
    }

    const minPages = Math.max(3, Math.ceil(pages.length * 0.4));
    for (const [pattern, pageSet] of patternPages.entries()) {
      if (pageSet.size >= minPages) {
        repeatedPatterns.add(pattern);
      }
    }
  }

  return pages.map((page) => {
    const count = page.lines.length;
    const filtered = page.lines.filter((line, idx) => {
      const inTop = isTopBandLine(line, idx, page.pageHeight);
      const inBottom = isBottomBandLine(line, idx, count, page.pageHeight);
      if (!inTop && !inBottom) return true;

      const trimmed = line.text.trim();
      if (PAGE_NUMBER_RE.test(trimmed) || DASHED_PAGE_NUMBER_RE.test(trimmed)) {
        return false;
      }
      if (inBottom && ROMAN_NUMERAL_RE.test(trimmed)) {
        return false;
      }
      if (pages.length >= 3 && repeatedPatterns.has(normalizeBandLine(trimmed))) {
        return false;
      }
      return true;
    });

    return {
      pageNumber: page.pageNumber,
      pageHeight: page.pageHeight,
      lines: filtered,
    };
  });
}

/**
 * Join consecutive wrapped lines in a paragraph while de-hyphenating broken words
 * and preserving real compound phrases (e.g. "up- to-date", "first- and second-order").
 */
export function joinLinesWithDehyphenation(lines: string[]): string {
  const cleanedLines = lines.map((l) => l.trim()).filter((l) => l.length > 0);
  if (cleanedLines.length === 0) return '';

  let joined = cleanedLines[0];
  for (let i = 1; i < cleanedLines.length; i++) {
    const next = cleanedLines[i];
    if (/[A-Za-z]{2,}-$/.test(joined) && /^[a-z]/.test(next)) {
      const leadingMatch = next.match(/^([a-z]+)/);
      const leadingToken = leadingMatch ? leadingMatch[1] : '';
      if (COMPOUND_SECOND_TOKENS.has(leadingToken)) {
        joined += ` ${next}`;
      } else {
        joined = `${joined.slice(0, -1)}${next}`;
      }
    } else {
      joined += ` ${next}`;
    }
  }

  return joined
    .replace(/([A-Za-z]{2,})-\s+([a-z]{2,})/g, (match, left: string, right: string) =>
      COMPOUND_SECOND_TOKENS.has(right) ? match : `${left}${right}`,
    )
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Group cleaned page lines into logical paragraphs, respecting vertical gaps,
 * short terminal lines, left-margin indents, and cross-page continuations.
 */
export function buildParagraphsFromPages(
  pages: PdfPageLines[],
): Array<{ text: string; pageNumber: number }> {
  const allLines = pages.flatMap((p) => p.lines);
  if (allLines.length === 0) return [];

  const positiveHeights = allLines.map((l) => l.height).filter((h) => h > 0);
  const medianHeight = positiveHeights.length > 0 ? percentile(positiveHeights, 0.5) : 0;

  const gaps: number[] = [];
  for (const page of pages) {
    for (let i = 1; i < page.lines.length; i++) {
      const gap = page.lines[i].y - page.lines[i - 1].y;
      if (gap > 0) gaps.push(gap);
    }
  }

  const medianLineGap =
    gaps.length > 0 ? percentile(gaps, 0.5) : medianHeight * 1.35 || 14;
  const bodyLeftMargin = percentile(
    allLines.map((l) => l.x),
    0.25,
  );
  const maxLineWidth = percentile(
    allLines.map((l) => l.width),
    0.9,
  );

  const paragraphs: Array<{ text: string; pageNumber: number }> = [];
  let current: { lines: string[]; pageNumber: number; lastLine: PdfLine } | null = null;

  const flushCurrent = () => {
    if (!current) return;
    const text = joinLinesWithDehyphenation(current.lines);
    if (text.length > 0) {
      paragraphs.push({ text, pageNumber: current.pageNumber });
    }
    current = null;
  };

  for (const page of pages) {
    if (page.lines.length === 0) continue;

    for (let i = 0; i < page.lines.length; i++) {
      const line = page.lines[i];
      if (i === 0) {
        if (current) {
          const prevText = current.lastLine.text.trim();
          const shouldContinueAcrossPage =
            prevText.endsWith('-') || !TERMINAL_PUNCT_RE.test(prevText);
          if (shouldContinueAcrossPage) {
            current.lines.push(line.text);
            current.lastLine = line;
          } else {
            flushCurrent();
            current = { lines: [line.text], pageNumber: page.pageNumber, lastLine: line };
          }
        } else {
          current = { lines: [line.text], pageNumber: page.pageNumber, lastLine: line };
        }
        continue;
      }

      const prev = page.lines[i - 1];
      const prevText = prev.text.trim();
      const verticalGapBreak = line.y - prev.y > medianLineGap * 1.45;
      const endsWithTerminal = TERMINAL_PUNCT_RE.test(prevText);
      const isShortPrevLine = prev.width < maxLineWidth * 0.78;
      const isIndentedCurrLine =
        line.x - bodyLeftMargin >= Math.max(8, line.height * 0.9);

      const startNewParagraph =
        verticalGapBreak ||
        (endsWithTerminal && (isShortPrevLine || isIndentedCurrLine));

      if (startNewParagraph) {
        flushCurrent();
        current = { lines: [line.text], pageNumber: page.pageNumber, lastLine: line };
      } else if (current) {
        current.lines.push(line.text);
        current.lastLine = line;
      } else {
        current = { lines: [line.text], pageNumber: page.pageNumber, lastLine: line };
      }
    }
  }

  flushCurrent();
  return paragraphs;
}

/**
 * Extract chapters from a PDF document's outline (`pdf.getOutline()`),
 * resolving string and array destinations to sentence indices.
 */
export async function extractPdfOutlineChapters(
  pdf: PdfOutlineDocumentLike,
  pageStartSentenceIndex: Map<number, number>,
  totalSentences: number,
  maxPageNumber?: number,
): Promise<ChapterInfo[]> {
  if (totalSentences <= 0) return [];

  const outline = await pdf.getOutline().catch(() => null);
  if (!outline || outline.length === 0) return [];

  const maxKeyPage =
    pageStartSentenceIndex.size > 0
      ? Math.max(...pageStartSentenceIndex.keys())
      : 0;
  const effectiveMaxPage =
    typeof maxPageNumber === 'number' && maxPageNumber > 0
      ? maxPageNumber
      : typeof pdf.numPages === 'number' && pdf.numPages > 0
        ? pdf.numPages
        : maxKeyPage;

  interface FlatNode {
    title: string;
    level: number;
    dest: string | unknown[] | null;
    order: number;
  }

  const flattened: FlatNode[] = [];
  let orderCounter = 0;

  const walk = (nodes: PdfOutlineNodeLike[], level: number) => {
    for (const node of nodes) {
      const title = (node.title ?? '').replace(/\s+/g, ' ').trim();
      if (title.length > 0 && node.dest) {
        flattened.push({
          title,
          level,
          dest: node.dest,
          order: orderCounter++,
        });
      }
      if (Array.isArray(node.items) && node.items.length > 0) {
        walk(node.items, level + 1);
      }
    }
  };
  walk(outline, 0);

  if (flattened.length === 0) return [];

  const sortedPageEntries = Array.from(pageStartSentenceIndex.entries()).sort(
    (a, b) => a[0] - b[0],
  );

  const mapPageToSentenceIndex = (pageNumber: number): number => {
    const direct = pageStartSentenceIndex.get(pageNumber);
    if (direct !== undefined) {
      return Math.max(0, Math.min(totalSentences - 1, direct));
    }
    const nextNonEmpty = sortedPageEntries.find(([p]) => p >= pageNumber);
    if (nextNonEmpty) {
      return Math.max(0, Math.min(totalSentences - 1, nextNonEmpty[1]));
    }
    if (sortedPageEntries.length > 0) {
      const last = sortedPageEntries[sortedPageEntries.length - 1][1];
      return Math.max(0, Math.min(totalSentences - 1, last));
    }
    return 0;
  };

  interface ResolvedEntry {
    title: string;
    level: number;
    pageNumber: number;
    startIndex: number;
    order: number;
  }

  const resolvedEntries: ResolvedEntry[] = [];

  for (const item of flattened) {
    let destArray: unknown[] | null = null;
    if (typeof item.dest === 'string') {
      destArray = await pdf.getDestination(item.dest).catch(() => null);
    } else if (Array.isArray(item.dest)) {
      destArray = item.dest;
    }

    if (!destArray || destArray.length === 0 || destArray[0] == null) continue;

    let pageIndex: number | null = null;
    const refOrIndex = destArray[0];
    if (typeof refOrIndex === 'number') {
      pageIndex = refOrIndex;
    } else if (typeof refOrIndex === 'object') {
      pageIndex = await pdf
        .getPageIndex(refOrIndex as PdfRefLike)
        .catch(() => null);
    }

    if (pageIndex === null || !Number.isFinite(pageIndex) || pageIndex < 0) {
      continue;
    }

    const pageNumber = Math.floor(pageIndex) + 1;
    if (pageNumber < 1 || (effectiveMaxPage > 0 && pageNumber > effectiveMaxPage)) {
      continue;
    }
    const startIndex = mapPageToSentenceIndex(pageNumber);
    resolvedEntries.push({
      title: item.title,
      level: item.level,
      pageNumber,
      startIndex,
      order: item.order,
    });
  }

  if (resolvedEntries.length === 0) return [];

  resolvedEntries.sort(
    (a, b) => a.startIndex - b.startIndex || a.level - b.level || a.order - b.order,
  );

  const deduped: ResolvedEntry[] = [];
  const seenStarts = new Set<number>();
  for (const entry of resolvedEntries) {
    if (seenStarts.has(entry.startIndex)) continue;
    seenStarts.add(entry.startIndex);
    deduped.push(entry);
  }

  const chapters: ChapterInfo[] = [];
  for (let i = 0; i < deduped.length; i++) {
    const curr = deduped[i];
    const nextStart = i + 1 < deduped.length ? deduped[i + 1].startIndex : totalSentences;
    const endIndex = Math.max(curr.startIndex, Math.min(totalSentences, nextStart));
    if (curr.startIndex >= endIndex) continue;

    chapters.push({
      id: `ch-${chapters.length + 1}`,
      title: curr.title,
      startIndex: curr.startIndex,
      endIndex,
      level: curr.level,
      pageNumber: curr.pageNumber,
    });
  }

  return chapters;
}

async function generatePdfThumbnail(pdf: PDFDocumentProxy): Promise<string> {
  let canvas: HTMLCanvasElement | null = null;
  let page: PDFPageProxy | null = null;
  try {
    page = await pdf.getPage(1);
    const { width, height } = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: Math.min(0.25, 512 / Math.max(width, height)) });
    canvas = document.createElement('canvas');
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return '';
    await page.render({ canvasContext: ctx, viewport }).promise;
    return canvas.toDataURL('image/jpeg', 0.65);
  } catch {
    return '';
  } finally {
    try {
      page?.cleanup();
    } catch { /* ignore */ }
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}

/** Split extracted document prose into speakable sentence chunks. */
export function splitDocumentText(fullText: string): string[] {
  const chunks = fullText.match(/[^.!?]+[.!?]+|\s*[^.!?]+$/g) || [fullText];
  return chunks.map((c) => c.trim()).filter((c) => c.length > 0);
}

/** Extract thumbnail, cleaned paragraphs, chapters, and sentence chunks from a PDF File. */
export async function extractPdfDocument(
  file: File,
  options: PdfImportOptions = {},
): Promise<DocumentRecord> {
  let pdf: PDFDocumentProxy | null = null;
  const { signal, onProgress, onWarning } = options;
  try {
    signal?.throwIfAborted();
    let arrayBuffer: ArrayBuffer | null = await file.arrayBuffer();
    signal?.throwIfAborted();
    pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
    arrayBuffer = null;

    const thumbnail = await generatePdfThumbnail(pdf);

    const pages: PdfPageLines[] = new Array(pdf.numPages);
    const BATCH_SIZE = 8;
    for (let start = 1; start <= pdf.numPages; start += BATCH_SIZE) {
      signal?.throwIfAborted();
      const end = Math.min(pdf.numPages, start + BATCH_SIZE - 1);
      onProgress?.(`Reading page ${end} of ${pdf.numPages}…`);
      const batch: Promise<void>[] = [];
      for (let i = start; i <= end; i++) {
        batch.push(
          (async (pageNum: number) => {
            const page = await pdf!.getPage(pageNum);
            const viewport = page.getViewport({ scale: 1 });
            const textContent = await page.getTextContent();

            const rawItems: PdfRawItem[] = [];
            for (const item of textContent.items) {
              if (
                !item ||
                typeof item !== 'object' ||
                !('str' in item) ||
                typeof item.str !== 'string' ||
                !('transform' in item) ||
                !Array.isArray(item.transform)
              ) {
                continue;
              }
              const tx = pdfjsLib.Util.transform(viewport.transform, item.transform);
              const itemHeight =
                'height' in item && typeof item.height === 'number' && item.height > 0
                  ? item.height
                  : Math.hypot(tx[2], tx[3]) || Math.hypot(tx[0], tx[1]) || 12;
              const itemWidth =
                'width' in item && typeof item.width === 'number' && item.width >= 0
                  ? item.width
                  : 0;
              const hasEOL =
                'hasEOL' in item && typeof item.hasEOL === 'boolean' ? item.hasEOL : false;

              rawItems.push({
                str: item.str,
                x: Number(tx[4]) || 0,
                // Pass bottom-up relative to viewport.height so extractLinesFromPageItems maps back to top-down tx[5]
                y: viewport.height - (Number(tx[5]) || 0),
                width: itemWidth,
                height: itemHeight,
                hasEOL,
              });
            }

            pages[pageNum - 1] = {
              pageNumber: pageNum,
              pageHeight: viewport.height,
              lines: extractLinesFromPageItems(rawItems, viewport.height, pageNum),
            };

            try {
              page.cleanup();
            } catch { /* ignore */ }
          })(i),
        );
      }
      await Promise.all(batch);
    }

    const warning = await recoverScans(pdf, pages, extractLinesFromPageItems, options);
    signal?.throwIfAborted();
    const cleanedPages = stripHeadersFootersAndPageNumbers(pages);
    const paragraphs = buildParagraphsFromPages(cleanedPages);

    const textChunks: string[] = [];
    const paragraphBreaks: number[] = [];
    const pageStartSentenceIndex = new Map<number, number>();

    for (const para of paragraphs) {
      const sentences = splitDocumentText(para.text);
      if (sentences.length === 0) continue;
      const startIdx = textChunks.length;
      paragraphBreaks.push(startIdx);
      if (!pageStartSentenceIndex.has(para.pageNumber)) {
        pageStartSentenceIndex.set(para.pageNumber, startIdx);
      }
      textChunks.push(...sentences);
    }

    if (textChunks.length === 0) {
      throw new Error(warning ?? 'No readable text found. Try a clearer scan or a PDF with selectable text.');
    }
    const chapters = await extractPdfOutlineChapters(
      pdf,
      pageStartSentenceIndex,
      textChunks.length,
      pdf.numPages,
    );

    signal?.throwIfAborted();
    if (warning) onWarning?.(warning);
    const now = Date.now();
    return {
      id: `doc-${now}-${Math.random().toString(36).slice(2, 8)}`,
      name: file.name,
      textChunks,
      thumbnail,
      lastReadIndex: 0,
      totalSentences: textChunks.length,
      addedAt: now,
      updatedAt: now,
      chapters,
      paragraphBreaks,
      sourceType: 'pdf',
    };
  } finally {
    if (pdf) {
      try {
        await pdf.destroy();
      } catch { /* ignore */ }
    }
  }
}
