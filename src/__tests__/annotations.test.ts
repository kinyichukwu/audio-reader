import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import type { AnnotationRecord } from '../annotations';
import type { DocumentRecord } from '../library';

type AnnotationsModule = typeof import('../annotations');
let annotations: AnnotationsModule;

function makeAnnotation(
  overrides: Partial<AnnotationRecord> = {},
): AnnotationRecord {
  return {
    id: 'ann-1',
    docId: 'doc-1',
    sentenceIndex: 0,
    kind: 'bookmark',
    sentenceText: 'First sentence of the book.',
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

function makeDoc(overrides: Partial<DocumentRecord> = {}): DocumentRecord {
  return {
    id: 'doc-1',
    name: 'Sample Book.epub',
    textChunks: ['First sentence.', 'Second sentence.', 'Third sentence.'],
    thumbnail: '',
    lastReadIndex: 0,
    totalSentences: 3,
    addedAt: 1000,
    ...overrides,
  };
}

beforeEach(async () => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.resetModules();
  annotations = (await import('../annotations')) as AnnotationsModule;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('src/annotations.ts', () => {
  it('supports IndexedDB CRUD sorted by sentenceIndex and deleteAnnotationsForDoc', async () => {
    const a2 = makeAnnotation({
      id: 'ann-2',
      docId: 'doc-1',
      sentenceIndex: 5,
      kind: 'note',
      note: 'Important insight',
      sentenceText: 'Sentence five.',
    });
    const a1 = makeAnnotation({
      id: 'ann-1',
      docId: 'doc-1',
      sentenceIndex: 1,
      kind: 'highlight',
      color: 'amber',
      sentenceText: 'Sentence one.',
    });
    const otherDoc = makeAnnotation({
      id: 'ann-other',
      docId: 'doc-2',
      sentenceIndex: 0,
      sentenceText: 'Other document.',
    });

    await annotations.upsertAnnotation(a2);
    await annotations.upsertAnnotation(a1);
    await annotations.upsertAnnotation(otherDoc);

    const listed = await annotations.listAnnotationsForDoc('doc-1');
    expect(listed.map((x) => x.id)).toEqual(['ann-1', 'ann-2']);

    // Update a1
    await annotations.upsertAnnotation({ ...a1, color: 'mint', updatedAt: 2000 });
    const updated = await annotations.listAnnotationsForDoc('doc-1');
    expect(updated[0].color).toBe('mint');

    // Delete single
    await annotations.deleteAnnotation('ann-1');
    expect((await annotations.listAnnotationsForDoc('doc-1')).map((x) => x.id)).toEqual(['ann-2']);

    // Delete all for doc-1 without touching doc-2
    await annotations.deleteAnnotationsForDoc('doc-1');
    expect(await annotations.listAnnotationsForDoc('doc-1')).toEqual([]);
    expect((await annotations.listAnnotationsForDoc('doc-2')).map((x) => x.id)).toEqual([
      'ann-other',
    ]);
  });

  it('syncAnnotationsForDoc merges server records, applies tombstones, resolves newer updatedAt, and pushes local-only items', async () => {
    const localOnly = makeAnnotation({
      id: 'local-1',
      docId: 'doc-1',
      sentenceIndex: 3,
      updatedAt: 1000,
    });
    const deletedElsewhere = makeAnnotation({
      id: 'del-1',
      docId: 'doc-1',
      sentenceIndex: 2,
      updatedAt: 900,
    });
    const sharedLocal = makeAnnotation({
      id: 'shared-1',
      docId: 'doc-1',
      sentenceIndex: 1,
      kind: 'note',
      note: 'Old note',
      updatedAt: 1000,
    });

    await annotations.upsertAnnotation(localOnly);
    await annotations.upsertAnnotation(deletedElsewhere);
    await annotations.upsertAnnotation(sharedLocal);

    const serverNew = makeAnnotation({
      id: 'srv-1',
      docId: 'doc-1',
      sentenceIndex: 0,
      updatedAt: 2000,
    });
    const sharedServer = makeAnnotation({
      id: 'shared-1',
      docId: 'doc-1',
      sentenceIndex: 1,
      kind: 'note',
      note: 'Updated from Mac',
      updatedAt: 3000,
    });

    const fetchMock = vi.fn().mockImplementation(async (url: unknown, opts?: RequestInit) => {
      if (String(url) === '/api/annotations/doc-1' && (!opts || !opts.method || opts.method === 'GET')) {
        return new Response(
          JSON.stringify({
            annotations: [serverNew, sharedServer],
            deletedIds: ['del-1'],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const merged = await annotations.syncAnnotationsForDoc('doc-1');
    expect(merged.map((a) => a.id)).toEqual(['srv-1', 'shared-1', 'local-1']);
    expect(merged.find((a) => a.id === 'shared-1')?.note).toBe('Updated from Mac');

    // local-only annotation pushed to server
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/annotations/doc-1/local-1',
      expect.objectContaining({ method: 'PUT' }),
    );
  });

  it('exportAnnotationsMarkdown formats headings, chapter titles, blockquotes, and notes in sentence order', () => {
    const doc = makeDoc();
    const md = annotations.exportAnnotationsMarkdown(doc, [
      makeAnnotation({
        id: 'n1',
        sentenceIndex: 2,
        kind: 'note',
        chapterTitle: 'Chapter 2',
        sentenceText: 'Third sentence.',
        note: 'Remember this point.',
      }),
      makeAnnotation({
        id: 'b1',
        sentenceIndex: 0,
        kind: 'bookmark',
        sentenceText: 'First sentence.',
      }),
    ]);

    expect(md).toBe(
      [
        '# Sample Book — Annotations',
        '',
        '## Bookmark · Sentence 1',
        '',
        '> First sentence.',
        '',
        '## Note · Sentence 3 · Chapter 2',
        '',
        '> Third sentence.',
        '',
        'Remember this point.',
        '',
      ].join('\n'),
    );
  });
});
