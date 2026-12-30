import { OPS, type PDFDocumentProxy, type PDFPageProxy } from 'pdfjs-dist';
import { apiUrl, isJsonResponse } from './api';
import type { PdfPageLines, PdfRawItem } from './pdf';

export interface PdfImportOptions {
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
  onWarning?: (message: string) => void;
}

const IMAGE_OPS = new Set([
  OPS.paintImageXObject, OPS.paintInlineImageXObject, OPS.paintInlineImageXObjectGroup,
  OPS.paintImageXObjectRepeat, OPS.paintImageMaskXObject, OPS.paintImageMaskXObjectGroup,
  OPS.paintImageMaskXObjectRepeat,
]);

export function needsOcr({ lines, pageHeight }: PdfPageLines): boolean {
  // A scan can have a native page number or a running title. Protect real
  // text layers, including short captions and non-Latin scripts.
  return !lines.some(({ text, y }) => /[\p{L}\p{N}]/u.test(text) &&
    ((y > pageHeight * 0.12 && y < pageHeight * 0.88) || text.length >= 80));
}

export function ocrScale(width: number, height: number): number {
  // Capture small print at up to 3x. Keep one canvas under 4 MP (16 MB RGBA)
  // and leave space for rounding each dimension up to a whole pixel.
  return Math.min(3, 3000 / Math.max(width, height), Math.sqrt(3_900_000 / (width * height)));
}

async function renderScan(page: PDFPageProxy, signal?: AbortSignal): Promise<Blob> {
  signal?.throwIfAborted();
  const { width, height } = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: ocrScale(width, height) });
  const canvas = document.createElement('canvas');
  try {
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) throw new Error('Canvas unavailable.');
    const task = page.render({ canvasContext: context, viewport, background: '#fff' });
    const cancel = () => task.cancel();
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      await task.promise;
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
    signal?.throwIfAborted();
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('Page too large.')), 'image/png');
    });
  } finally {
    canvas.width = canvas.height = 0;
  }
}

async function request(path: string, timeoutMs: number, signal?: AbortSignal, body?: Blob) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal?.throwIfAborted();
  signal?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(cancel, timeoutMs);
  try {
    const response = await fetch(apiUrl(path), {
      method: body ? 'POST' : 'GET',
      body, signal: controller.signal, cache: 'no-store', redirect: 'error',
    });
    if (!isJsonResponse(response)) throw new Error('Local OCR unavailable.');
    return await response.json();
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

export function scaleOcrItems(items: PdfRawItem[], width: number, height: number): PdfRawItem[] {
  return items.filter(item => item && typeof item.str === 'string' && item.str.trim() &&
    [item.x, item.y, item.width, item.height].every(Number.isFinite) &&
    item.width > 0 && item.height > 0)
    .map(item => ({
      str: item.str.trim(), x: item.x * width, y: item.y * height,
      width: item.width * width, height: item.height * height,
    }));
}

/** Process candidate pages serially, preserving the original PDF page positions. */
export async function recoverScans(
  pdf: PDFDocumentProxy,
  pages: PdfPageLines[],
  extractLines: (items: PdfRawItem[], height: number, pageNumber: number) => PdfPageLines['lines'],
  { onProgress, signal }: PdfImportOptions,
): Promise<string | undefined> {
  let available: boolean | undefined;
  let failures = 0;
  let consecutiveErrors = 0;
  for (const entry of pages) {
    signal?.throwIfAborted();
    if (!needsOcr(entry)) continue;
    const page = await pdf.getPage(entry.pageNumber);
    try {
      // Blank separator pages should neither trigger an upload nor a warning.
      const ops = await page.getOperatorList();
      if (!ops.fnArray.some((op: number) => IMAGE_OPS.has(op))) continue;
      signal?.throwIfAborted();
      if (available === undefined) {
        const health = await request('/api/health', 5000, signal).catch(() => null);
        signal?.throwIfAborted();
        available = health?.ocr === 'vision' || health?.ocr === 'tesseract';
      }
      if (!available || consecutiveErrors >= 3) {
        failures++;
        continue;
      }
      onProgress?.(`Recognizing text on page ${entry.pageNumber} of ${pages.length}…`);
      const image = await renderScan(page, signal);
      const result = await request('/api/ocr-page', 125_000, signal, image);
      const { width, height } = page.getViewport({ scale: 1 });
      const items = scaleOcrItems(result.items, width, height);
      const lines = extractLines(items, height, entry.pageNumber);
      if (lines.length) entry.lines = lines;
      consecutiveErrors = 0;
    } catch {
      signal?.throwIfAborted();
      failures++;
      consecutiveErrors++;
    } finally {
      page.cleanup();
    }
  }
  if (failures > 0) {
    const pages = failures === 1 ? '1 image page' : `${failures} image pages`;
    return available === false
      ? `Could not check ${pages} for text. Start the local server with macOS Command Line Tools or Tesseract (English) installed and reimport for OCR.`
      : `Text recognition failed on ${pages}. Check the local server and try importing again.`;
  }
}
