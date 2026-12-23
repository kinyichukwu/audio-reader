import { afterEach, describe, it, expect, vi } from 'vitest';
import { createDocumentFromText, ingestArticleUrl } from '../ingest';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('src/ingest.ts', () => {
  describe('createDocumentFromText', () => {
    it('splits blank-line-separated paragraphs into sentences and tracks paragraphBreaks', () => {
      const doc = createDocumentFromText(
        'My Notes',
        'First sentence. Second sentence!\n\nThird sentence in paragraph two.',
      );

      expect(doc.name).toBe('My Notes');
      expect(doc.sourceType).toBe('text');
      expect(doc.textChunks).toEqual([
        'First sentence.',
        'Second sentence!',
        'Third sentence in paragraph two.',
      ]);
      expect(doc.paragraphBreaks).toEqual([0, 2]);
      expect(doc.totalSentences).toBe(3);
    });

    it('falls back to single newlines when no blank lines exist', () => {
      const doc = createDocumentFromText('', 'Line one.\nLine two.');
      expect(doc.name).toBe('Pasted Text');
      expect(doc.textChunks).toEqual(['Line one.', 'Line two.']);
      expect(doc.paragraphBreaks).toEqual([0, 1]);
    });

    it('throws when input text is blank', () => {
      expect(() => createDocumentFromText('Empty', '   \n\t  ')).toThrow(
        /paste some text/i,
      );
    });
  });

  describe('ingestArticleUrl', () => {
    it('calls POST /api/ingest-url and converts JSON paragraphs into a url DocumentRecord', async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            title: 'Parsed Web Article',
            url: 'https://example.com/final-article',
            paragraphs: [
              'Lead paragraph sentence one. Sentence two!',
              'Second paragraph sentence.',
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
      vi.stubGlobal('fetch', fetchMock);

      const doc = await ingestArticleUrl('https://example.com/article');

      expect(fetchMock).toHaveBeenCalledWith('/api/ingest-url', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://example.com/article' }),
      });
      expect(doc.name).toBe('Parsed Web Article');
      expect(doc.sourceType).toBe('url');
      expect(doc.sourceUrl).toBe('https://example.com/final-article');
      expect(doc.textChunks).toEqual([
        'Lead paragraph sentence one.',
        'Sentence two!',
        'Second paragraph sentence.',
      ]);
      expect(doc.paragraphBreaks).toEqual([0, 2]);
    });

    it('throws helpful Paste Text guidance when /api/ingest-url returns HTML SPA fallback', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          new Response('<!doctype html><html><body>SPA</body></html>', {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          }),
        ),
      );

      await expect(ingestArticleUrl('https://example.com/post')).rejects.toThrow(
        /Paste Text/i,
      );
    });

    it('rejects non-http/https protocols before making a network call', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      await expect(ingestArticleUrl('file:///etc/passwd')).rejects.toThrow(
        /Only http:\/\/ and https:\/\/ URLs/,
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});
