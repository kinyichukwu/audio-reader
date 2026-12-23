import { describe, it, expect } from 'vitest';
import {
  buildParagraphsFromPages,
  extractLinesFromPageItems,
  extractPdfOutlineChapters,
  joinLinesWithDehyphenation,
  splitDocumentText,
  stripHeadersFootersAndPageNumbers,
  type PdfOutlineDocumentLike,
  type PdfPageLines,
  type PdfRawItem,
} from '../pdf';

describe('src/pdf.ts', () => {
  it('splits document text into trimmed non-empty sentences', () => {
    expect(splitDocumentText('Hello world. Second sentence!  Trailing fragment')).toEqual([
      'Hello world.',
      'Second sentence!',
      'Trailing fragment',
    ]);
  });

  it('returns empty array for blank text', () => {
    expect(splitDocumentText('   \n\t  ')).toEqual([]);
  });

  it('groups raw PDF items by Y coordinate, sorts top-to-bottom and left-to-right, and infers spaces from X gaps', () => {
    const pageHeight = 800;
    // Bottom-up PDF y coordinates: larger y = higher on page
    const items: PdfRawItem[] = [
      { str: 'world.', x: 112, y: 700, width: 32, height: 12 },
      { str: 'Hello', x: 72, y: 701, width: 30, height: 12 }, // within yTolerance of 700
      { str: 'Next', x: 72, y: 680, width: 24, height: 12 },
      { str: 'line', x: 102, y: 680, width: 20, height: 12 },
      { str: '!', x: 122.5, y: 680, width: 4, height: 12 }, // tiny gap -> no space before '!'
      { str: '   ', x: 72, y: 650, width: 10, height: 12 }, // whitespace-only line skipped
    ];

    const lines = extractLinesFromPageItems(items, pageHeight, 1);
    expect(lines).toHaveLength(2);
    expect(lines[0].text).toBe('Hello world.');
    expect(lines[0].pageNumber).toBe(1);
    expect(lines[0].y).toBeLessThan(lines[1].y);
    expect(lines[1].text).toBe('Next line!');
  });

  it('strips repeated running headers/footers across >=3 pages and standalone page numbers/roman numerals', () => {
    const pageHeight = 800;
    const makePage = (pageNumber: number, bodyText: string, footerText: string): PdfPageLines => ({
      pageNumber,
      pageHeight,
      lines: [
        { text: 'The Great Book', x: 72, y: 40, width: 150, height: 12, pageNumber },
        { text: bodyText, x: 72, y: 200, width: 400, height: 12, pageNumber },
        { text: `Chapter 1 — Page ${pageNumber}`, x: 72, y: 760, width: 180, height: 10, pageNumber },
        { text: footerText, x: 280, y: 780, width: 20, height: 10, pageNumber },
      ],
    });

    const pages: PdfPageLines[] = [
      makePage(1, 'First body paragraph.', '1'),
      makePage(2, 'Second body paragraph.', 'Page 2 of 4'),
      makePage(3, 'Third body paragraph.', '- 3 -'),
      makePage(4, 'Fourth body paragraph.', 'iv'),
    ];

    const cleaned = stripHeadersFootersAndPageNumbers(pages);
    expect(cleaned.map((p) => p.lines.map((l) => l.text))).toEqual([
      ['First body paragraph.'],
      ['Second body paragraph.'],
      ['Third body paragraph.'],
      ['Fourth body paragraph.'],
    ]);

    // Standalone page number stripping also applies on a single page
    const singleCleaned = stripHeadersFootersAndPageNumbers([
      {
        pageNumber: 1,
        pageHeight,
        lines: [
          { text: 'Only body line.', x: 72, y: 200, width: 150, height: 12, pageNumber: 1 },
          { text: '42', x: 280, y: 780, width: 14, height: 10, pageNumber: 1 },
        ],
      },
    ]);
    expect(singleCleaned[0].lines.map((l) => l.text)).toEqual(['Only body line.']);
  });

  it('de-hyphenates wrapped words like "inter- national" while preserving compound coordinate phrases', () => {
    expect(
      joinLinesWithDehyphenation(['This is an inter-', 'national collaboration.']),
    ).toBe('This is an international collaboration.');

    expect(
      joinLinesWithDehyphenation(['Also inline wrap exam-', 'ple should merge.']),
    ).toBe('Also inline wrap example should merge.');

    // Real compound coordinate phrases and mid-line hyphenated compounds are preserved
    expect(
      joinLinesWithDehyphenation(['Both first-', 'and second-order effects matter.']),
    ).toBe('Both first- and second-order effects matter.');

    expect(
      joinLinesWithDehyphenation(['A state-of-the-art', 'system and long-', 'or short-term docs.']),
    ).toBe('A state-of-the-art system and long- or short-term docs.');
  });

  it('detects paragraph breaks via vertical gaps, short terminal lines, indents, and cross-page continuations', () => {
    const pageHeight = 800;
    const pages: PdfPageLines[] = [
      {
        pageNumber: 1,
        pageHeight,
        lines: [
          { text: 'First line continues', x: 72, y: 100, width: 420, height: 12, pageNumber: 1 },
          { text: 'onto a short end.', x: 72, y: 118, width: 150, height: 12, pageNumber: 1 },
          // Short terminal line triggers new paragraph
          { text: 'Second paragraph starts here', x: 72, y: 136, width: 420, height: 12, pageNumber: 1 },
          { text: 'and wraps across page', x: 72, y: 154, width: 420, height: 12, pageNumber: 1 },
        ],
      },
      {
        pageNumber: 2,
        pageHeight,
        lines: [
          // No terminal punct at end of page 1 -> continues paragraph across page boundary
          { text: 'boundary smoothly.', x: 72, y: 100, width: 200, height: 12, pageNumber: 2 },
          // Large vertical gap triggers new paragraph
          { text: 'Third paragraph after gap.', x: 72, y: 160, width: 350, height: 12, pageNumber: 2 },
          // Indented line after terminal punctuation triggers new paragraph
          { text: 'Indented fourth paragraph.', x: 96, y: 178, width: 300, height: 12, pageNumber: 2 },
        ],
      },
    ];

    const paragraphs = buildParagraphsFromPages(pages);
    expect(paragraphs).toEqual([
      { text: 'First line continues onto a short end.', pageNumber: 1 },
      { text: 'Second paragraph starts here and wraps across page boundary smoothly.', pageNumber: 1 },
      { text: 'Third paragraph after gap.', pageNumber: 2 },
      { text: 'Indented fourth paragraph.', pageNumber: 2 },
    ]);
  });

  it('extracts and maps PDF outline chapters using string destinations, object refs, and numeric page indices', async () => {
    const refPage0 = { num: 10, gen: 0 };
    const refPage2 = { num: 30, gen: 0 };

    const mockPdf: PdfOutlineDocumentLike = {
      async getOutline() {
        return [
          {
            title: 'Part I: Intro',
            dest: 'dest-intro',
            items: [
              { title: 'Section 1.1', dest: [refPage0] }, // same startIndex as Part I -> deduped
              { title: 'Section 1.2', dest: [1] }, // numeric page index 1 -> page 2
            ],
          },
          {
            title: 'Part II: Conclusion',
            dest: [refPage2],
          },
        ];
      },
      async getDestination(id: string) {
        if (id === 'dest-intro') return [refPage0];
        return null;
      },
      async getPageIndex(ref) {
        if (ref === refPage0) return 0;
        if (ref === refPage2) return 2;
        throw new Error('Unknown ref');
      },
    };

    const pageStartSentenceIndex = new Map<number, number>([
      [1, 0],
      [2, 5],
      [3, 12],
    ]);

    const chapters = await extractPdfOutlineChapters(mockPdf, pageStartSentenceIndex, 20);
    expect(chapters).toEqual([
      { id: 'ch-1', title: 'Part I: Intro', startIndex: 0, endIndex: 5, level: 0, pageNumber: 1 },
      { id: 'ch-2', title: 'Section 1.2', startIndex: 5, endIndex: 12, level: 1, pageNumber: 2 },
      { id: 'ch-3', title: 'Part II: Conclusion', startIndex: 12, endIndex: 20, level: 0, pageNumber: 3 },
    ]);
  });

  it('returns empty chapters array when PDF outline is null or empty', async () => {
    const mockPdf: PdfOutlineDocumentLike = {
      async getOutline() {
        return null;
      },
      async getDestination() {
        return null;
      },
      async getPageIndex() {
        return 0;
      },
    };

    const chapters = await extractPdfOutlineChapters(mockPdf, new Map([[1, 0]]), 4);
    expect(chapters).toEqual([]);
  });

  it('preserves body lines and numbered headings on sparse pages while stripping strict Y-band headers/footers', () => {
    const pageHeight = 1000;
    // Header at y=60 (<= 0.12*H = 120), Footer at y=940 (>= 0.88*H = 880)
    // Sparse 3-line pages: header + 1 numbered heading/body line in middle + footer
    const pages: PdfPageLines[] = Array.from({ length: 10 }, (_, idx) => {
      const pageNumber = idx + 1;
      return {
        pageNumber,
        pageHeight,
        lines: [
          { text: 'Journal of Audio Studies', x: 72, y: 60, width: 200, height: 12, pageNumber },
          {
            text: pageNumber % 2 === 1 ? `${pageNumber}` : `Section ${pageNumber} Overview`,
            x: 72,
            y: 300,
            width: 180,
            height: 14,
            pageNumber,
          },
          { text: `Page ${pageNumber} of 10`, x: 250, y: 940, width: 100, height: 10, pageNumber },
        ],
      };
    });

    const cleaned = stripHeadersFootersAndPageNumbers(pages);
    expect(cleaned.map((p) => p.lines.map((l) => l.text))).toEqual([
      ['1'],
      ['Section 2 Overview'],
      ['3'],
      ['Section 4 Overview'],
      ['5'],
      ['Section 6 Overview'],
      ['7'],
      ['Section 8 Overview'],
      ['9'],
      ['Section 10 Overview'],
    ]);
  });

  it('orders 2-column PDF pages left-column first then right-column without interleaving', () => {
    const pageHeight = 800;
    // Bottom-up y coordinates: 700 (top=100), 680 (top=120), 660 (top=140)
    const items: PdfRawItem[] = [
      { str: 'Right line 1.', x: 320, y: 700, width: 120, height: 12 },
      { str: 'Left line 1.', x: 50, y: 700, width: 120, height: 12 },
      { str: 'Right line 2.', x: 320, y: 680, width: 120, height: 12 },
      { str: 'Left line 2.', x: 50, y: 680, width: 120, height: 12 },
      { str: 'Right line 3.', x: 320, y: 660, width: 120, height: 12 },
      { str: 'Left line 3.', x: 50, y: 660, width: 120, height: 12 },
    ];

    const lines = extractLinesFromPageItems(items, pageHeight, 1);
    expect(lines.map((l) => l.text)).toEqual([
      'Left line 1.',
      'Left line 2.',
      'Left line 3.',
      'Right line 1.',
      'Right line 2.',
      'Right line 3.',
    ]);
  });

  it('skips out-of-bounds outline destinations while preserving subsequent valid chapters', async () => {
    const ref99 = { num: 99, gen: 0 };
    const ref5 = { num: 5, gen: 0 };

    const mockPdf: PdfOutlineDocumentLike & { numPages: number } = {
      numPages: 5,
      async getOutline() {
        return [
          { title: 'Beyond End', dest: [ref99] },
          { title: 'Final Chapter', dest: [ref5] },
        ];
      },
      async getDestination() {
        return null;
      },
      async getPageIndex(ref) {
        if (ref === ref99) return 98; // page 99 on a 5-page PDF
        if (ref === ref5) return 4; // page 5
        throw new Error('Unknown ref');
      },
    };

    const pageStartSentenceIndex = new Map<number, number>([
      [1, 0],
      [5, 10],
    ]);

    const chapters = await extractPdfOutlineChapters(mockPdf, pageStartSentenceIndex, 16);
    expect(chapters).toEqual([
      { id: 'ch-1', title: 'Final Chapter', startIndex: 10, endIndex: 16, level: 0, pageNumber: 5 },
    ]);
  });
});
