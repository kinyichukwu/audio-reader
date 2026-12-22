/**
 * src/pdf.ts — Memory-disciplined PDF thumbnail rendering & sentence extraction.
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

interface TextItemLike {
  str?: string;
}

async function generatePdfThumbnail(pdf: PDFDocumentProxy): Promise<string> {
  let canvas: HTMLCanvasElement | null = null;
  let page: PDFPageProxy | null = null;
  try {
    page = await pdf.getPage(1);
    const viewport = page.getViewport({ scale: 0.25 });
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

/** Extract thumbnail + sentence chunks from a PDF File into a DocumentRecord. */
export async function extractPdfDocument(file: File): Promise<DocumentRecord> {
  let pdf: PDFDocumentProxy | null = null;
  try {
    let arrayBuffer: ArrayBuffer | null = await file.arrayBuffer();
    pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
    arrayBuffer = null;

    const thumbnail = await generatePdfThumbnail(pdf);

    const pageTexts: string[] = new Array(pdf.numPages);
    const BATCH_SIZE = 8;
    for (let start = 1; start <= pdf.numPages; start += BATCH_SIZE) {
      const end = Math.min(pdf.numPages, start + BATCH_SIZE - 1);
      const batch: Promise<void>[] = [];
      for (let i = start; i <= end; i++) {
        batch.push(
          (async (pageNum: number) => {
            const page = await pdf!.getPage(pageNum);
            const textContent = await page.getTextContent();
            pageTexts[pageNum - 1] = textContent.items
              .map((item) => (item as TextItemLike).str ?? '')
              .join(' ');
            try {
              page.cleanup();
            } catch { /* ignore */ }
          })(i),
        );
      }
      await Promise.all(batch);
    }

    const validChunks = splitDocumentText(pageTexts.join(' '));
    const now = Date.now();
    return {
      id: `doc-${now}-${Math.random().toString(36).slice(2, 8)}`,
      name: file.name,
      textChunks: validChunks,
      thumbnail,
      lastReadIndex: 0,
      totalSentences: validChunks.length,
      addedAt: now,
      updatedAt: now,
    };
  } finally {
    if (pdf) {
      try {
        await pdf.destroy();
      } catch { /* ignore */ }
    }
  }
}
