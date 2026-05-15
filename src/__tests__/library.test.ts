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
