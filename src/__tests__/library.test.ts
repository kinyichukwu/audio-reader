/**
 * src/__tests__/library.test.ts
 *
 * Test suite for src/library.ts.
 *
 * Strategy:
 *  - vi.resetModules() + dynamic import in beforeEach gives each test a
 *    fresh module with a clean dbPromise singleton.
 *  - A new IDBFactory instance is assigned to globalThis.indexedDB before
 *    each test so every test starts with a completely empty database, even
 *    though fake-indexeddb/auto is imported once at the top via setup.ts.
 */

import { beforeEach, describe, it, expect, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';

type LibraryModule = typeof import('../library');
let lib: LibraryModule;

function makeDoc(overrides: Partial<import('../library').DocumentRecord> = {}): import('../library').DocumentRecord {
  return {
    id: 'doc-1',
    name: 'Test Document',
    textChunks: ['Hello world.'],
    thumbnail: 'data:image/png;base64,abc',
    lastReadIndex: 0,
    totalSentences: 1,
    addedAt: Date.now(),
    ...overrides,
  };
}

beforeEach(async () => {
  // Give each test a completely fresh in-memory IndexedDB instance so that
  // records from one test cannot bleed into another.
  (globalThis as any).indexedDB = new IDBFactory();
  vi.resetModules();
  lib = await import('../library') as LibraryModule;
});

describe('library IndexedDB operations', () => {
  /* 1. putDocument then getAllDocuments returns the doc */
  it('putDocument then getAllDocuments returns the stored document', async () => {
    const doc = makeDoc();
    await lib.putDocument(doc);

    const all = await lib.getAllDocuments();
    expect(all).toHaveLength(1);
    expect(all[0]).toEqual(doc);
  });

  /* 2. getAllDocuments on empty store returns [] */
  it('getAllDocuments on empty store returns empty array', async () => {
    const all = await lib.getAllDocuments();
    expect(all).toEqual([]);
  });

  /* 3. getDocument returns the right record by id */
  it('getDocument returns the correct record by id', async () => {
    const doc = makeDoc({ id: 'abc-123', name: 'My PDF' });
    await lib.putDocument(doc);

    const found = await lib.getDocument('abc-123');
    expect(found).toEqual(doc);
  });

  /* 4. getDocument with unknown id returns undefined */
  it('getDocument with unknown id returns undefined', async () => {
    const result = await lib.getDocument('nonexistent-id');
    expect(result).toBeUndefined();
  });

  /* 5. deleteDocument removes the record so getAllDocuments returns [] */
  it('deleteDocument removes the document from the store', async () => {
    const doc = makeDoc({ id: 'to-delete' });
    await lib.putDocument(doc);

    await lib.deleteDocument('to-delete');

    const all = await lib.getAllDocuments();
    expect(all).toHaveLength(0);
  });

  /* 6. updateProgress updates lastReadIndex without touching other fields */
  it('updateProgress updates lastReadIndex without affecting other fields', async () => {
    const doc = makeDoc({ id: 'progress-doc', lastReadIndex: 0, totalSentences: 10 });
    await lib.putDocument(doc);

    await lib.updateProgress('progress-doc', 7);

    const updated = await lib.getDocument('progress-doc');
    expect(updated).toBeDefined();
    expect(updated!.lastReadIndex).toBe(7);
    // Other fields should be unchanged
    expect(updated!.name).toBe(doc.name);
    expect(updated!.textChunks).toEqual(doc.textChunks);
    expect(updated!.totalSentences).toBe(10);
    expect(updated!.thumbnail).toBe(doc.thumbnail);
  });

  /* 7. getAllDocuments returns docs sorted newest-first when multiple exist */
  it('getAllDocuments returns documents sorted newest-first', async () => {
    const older = makeDoc({ id: 'doc-old', name: 'Older', addedAt: 1000 });
    const newer = makeDoc({ id: 'doc-new', name: 'Newer', addedAt: 2000 });
    const newest = makeDoc({ id: 'doc-newest', name: 'Newest', addedAt: 3000 });

    // Insert out of order to confirm sorting is applied
    await lib.putDocument(older);
    await lib.putDocument(newest);
    await lib.putDocument(newer);

    const all = await lib.getAllDocuments();
    expect(all).toHaveLength(3);
    expect(all[0].id).toBe('doc-newest');
    expect(all[1].id).toBe('doc-new');
    expect(all[2].id).toBe('doc-old');
  });
});

describe('library server sync', () => {
  it('pulls server documents, applies tombstones, merges newer progress, and pushes local-only docs', async () => {
    const localOnly = makeDoc({ id: 'local-1', name: 'Phone Upload.pdf', addedAt: 1000, updatedAt: 1000 });
    const deletedElsewhere = makeDoc({ id: 'del-1', name: 'Old Doc.pdf', addedAt: 900 });
    const sharedLocal = makeDoc({
      id: 'shared-1',
      name: 'Shared Book.pdf',
      lastReadIndex: 2,
      addedAt: 1500,
      updatedAt: 1500,
    });
    await lib.putDocument(localOnly);
    await lib.putDocument(deletedElsewhere);
    await lib.putDocument(sharedLocal);

    const fromMac = makeDoc({ id: 'mac-1', name: 'Mac Book.pdf', addedAt: 2000, updatedAt: 2000 });
    const sharedServer = makeDoc({
      id: 'shared-1',
      name: 'Shared Book.pdf',
      lastReadIndex: 9,
      addedAt: 1500,
      updatedAt: 3000,
    });

    const fetchMock = vi.fn().mockImplementation(async (url: unknown, opts?: RequestInit) => {
      if (String(url) === '/api/library' && (!opts || !opts.method || opts.method === 'GET')) {
        return new Response(
          JSON.stringify({ documents: [fromMac, sharedServer], deletedIds: ['del-1'] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      const merged = await lib.syncLibraryFromServer();
      const ids = merged.map((d) => d.id);
      expect(ids).toEqual(['mac-1', 'shared-1', 'local-1']);
      expect(merged.find((d) => d.id === 'shared-1')?.lastReadIndex).toBe(9);
      expect(await lib.getDocument('del-1')).toBeUndefined();

      // Local-only document should have been pushed up to the server.
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/library/local-1',
        expect.objectContaining({ method: 'PUT' }),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps local IndexedDB documents intact when /api/library returns HTML SPA fallback', async () => {
    const doc = makeDoc({ id: 'offline-1', name: 'Offline.pdf' });
    await lib.putDocument(doc);

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response('<!doctype html><html></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        }),
      ),
    );
    try {
      const result = await lib.syncLibraryFromServer();
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe('offline-1');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
