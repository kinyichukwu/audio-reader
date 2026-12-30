import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as pdfjsLib from 'pdfjs-dist';
import { extractPdfDocument } from '../pdf';
import { ocrScale, scaleOcrItems } from '../pdfOcr';

vi.mock('pdfjs-dist', async importOriginal => ({
  ...await importOriginal<typeof import('pdfjs-dist')>(),
  getDocument: vi.fn(),
}));

const image = new Blob(['scan'], { type: 'image/png' });
const file = { arrayBuffer: async () => new ArrayBuffer(1), name: 'scan.pdf' } as File;
const fetchPage = vi.fn();

function mockPage(text = '', hasImage = true) {
  return {
    getViewport: ({ scale }: { scale: number }) => ({
      width: 600 * scale, height: 800 * scale, transform: [1, 0, 0, 1, 0, 0],
    }),
    getTextContent: async () => ({
      items: text ? [{ str: text, transform: [1, 0, 0, 1, 40, 300], height: 14, width: 210 }] : [],
    }),
    getOperatorList: vi.fn(async () => ({ fnArray: hasImage ? [pdfjsLib.OPS.paintImageXObject] : [] })),
    render: vi.fn(() => ({ promise: Promise.resolve(), cancel: vi.fn() })),
    cleanup: vi.fn(),
  };
}

function mockDocument(...pages: ReturnType<typeof mockPage>[]) {
  const pdf = {
    getPage: async (n: number) => pages[n - 1],
    getOutline: async () => [{ title: 'Scanned section', dest: [1] }],
    numPages: pages.length,
    destroy: vi.fn(async () => {}),
  };
  vi.mocked(pdfjsLib.getDocument).mockReturnValue({
    promise: Promise.resolve(pdf),
  } as unknown as ReturnType<typeof pdfjsLib.getDocument>);
  return pdf;
}

function json(data: unknown) {
  return { ok: true, headers: new Headers({ 'content-type': 'application/json' }), json: async () => data };
}

beforeEach(() => {
  vi.stubGlobal('fetch', fetchPage.mockReset());
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('cover');
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(callback => callback(image));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('PDF image-page recovery', () => {
  it('bounds page raster memory and normalizes OCR items to the PDF viewport', () => {
    for (const [w, h] of [[600, 800], [10_000, 12_000], [100, 8000]]) {
      const scale = ocrScale(w, h);
      expect(Math.ceil(w * scale) * Math.ceil(h * scale)).toBeLessThanOrEqual(4_000_000);
      expect(Math.max(w, h) * scale).toBeLessThanOrEqual(3000);
    }
    expect(scaleOcrItems([
      { str: 'Hello', x: 0.1, y: 0.75, width: 0.3, height: 0.05 },
      { str: 'Corrupt', x: NaN, y: 0.75, width: 0.3, height: 0.05 },
    ], 600, 800)).toEqual([{ str: 'Hello', x: 60, y: 600, width: 180, height: 40 }]);
  });

  it('does not upload native pages or blank separators', async () => {
    const native = mockPage('こんにちは。');
    mockDocument(native, mockPage('', false));
    const doc = await extractPdfDocument(file);
    expect(doc.textChunks).toEqual(['こんにちは。']);
    expect(native.getOperatorList).not.toHaveBeenCalled();
    expect(fetchPage).not.toHaveBeenCalled();
  });

  it('inserts OCR between native pages and preserves chapter indices', async () => {
    const pdf = mockDocument(mockPage('First.'), mockPage(), mockPage('Last.'));
    fetchPage.mockResolvedValueOnce(json({ ocr: 'vision' })).mockResolvedValueOnce(json({
      items: [
        { str: 'Page 2', x: 0.4, y: 0.04, width: 0.1, height: 0.02 },
        { str: 'Scanned text.', x: 0.1, y: 0.6, width: 0.5, height: 0.02 },
      ],
    }));
    const onProgress = vi.fn();
    const doc = await extractPdfDocument(file, { onProgress });
    expect(doc.textChunks).toEqual(['First.', 'Scanned text.', 'Last.']);
    expect(doc.chapters?.[0]).toMatchObject({ pageNumber: 2, startIndex: 1, endIndex: 3 });
    expect(onProgress).toHaveBeenCalledWith('Recognizing text on page 2 of 3…');
    expect(fetchPage).toHaveBeenCalledTimes(2);
    expect(fetchPage).toHaveBeenLastCalledWith('/api/ocr-page', expect.objectContaining({ method: 'POST', body: image }));
    expect(pdf.destroy).toHaveBeenCalled();
  });

  it('warns once on partial recovery and never creates an empty book without an engine', async () => {
    fetchPage.mockResolvedValue(json({ ocr: null }));
    const onWarning = vi.fn();
    mockDocument(mockPage('Readable.'), mockPage(), mockPage());
    const doc = await extractPdfDocument(file, { onWarning });
    expect(doc.textChunks).toEqual(['Readable.']);
    expect(onWarning).toHaveBeenCalledWith(expect.stringContaining('2 image pages'));
    expect(fetchPage).toHaveBeenCalledTimes(1);
    mockDocument(mockPage());
    await expect(extractPdfDocument(file)).rejects.toThrow('Tesseract');
  });

  it('releases the PDF after a cancelled import and never opens a partial book', async () => {
    const pdf = mockDocument(mockPage(), mockPage());
    const controller = new AbortController();
    fetchPage.mockResolvedValueOnce(json({ ocr: 'tesseract' }));
    await expect(extractPdfDocument(file, {
      signal: controller.signal,
      onProgress: message => { if (message.startsWith('Recognizing')) controller.abort(); },
    })).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(pdf.destroy).toHaveBeenCalled();
  });
});
