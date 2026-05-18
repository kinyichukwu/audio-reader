/**
 * src/__tests__/summaries.test.ts
 *
 * Test suite for src/summaries.ts.
 *
 * Strategy (mirrors library.test.ts):
 *  - vi.resetModules() + dynamic import in beforeEach gives each test a
 *    fresh module with a clean dbPromise singleton.
 *  - A new IDBFactory instance is assigned to globalThis.indexedDB before
 *    each test so every test starts with a completely empty database.
 */

import { beforeEach, describe, it, expect, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';

type SummariesModule = typeof import('../summaries');
let sums: SummariesModule;

beforeEach(async () => {
  // Fresh in-memory IndexedDB for every test — no bleed-over between tests.
  (globalThis as unknown as { indexedDB: IDBFactory }).indexedDB = new IDBFactory();
  vi.resetModules();
  sums = await import('../summaries') as SummariesModule;
});

describe('summaries IndexedDB operations', () => {
  /* 1. put then get → retrieved record matches stored values */
  it('getSummary returns the record that was stored by putSummary', async () => {
    const record: import('../summaries').SummaryRecord = {
      docId: 'doc-001',
      summary: 'This document covers quantum mechanics fundamentals.',
      generatedAt: 1700000000000,
      totalSentences: 1,
      totalWords: 6,
    };

    await sums.putSummary(record);
    const found = await sums.getSummary('doc-001');

    expect(found).toBeDefined();
    expect(found!.docId).toBe(record.docId);
    expect(found!.summary).toBe(record.summary);
    expect(found!.generatedAt).toBe(record.generatedAt);
  });

  /* 2. get non-existent → returns undefined */
  it('getSummary returns undefined for a docId that was never stored', async () => {
    const result = await sums.getSummary('nonexistent-doc');
    expect(result).toBeUndefined();
  });

  /* 3. put then delete then get → returns undefined */
  it('getSummary returns undefined after deleteSummary removes the record', async () => {
    await sums.putSummary({
      docId: 'doc-to-delete',
      summary: 'A summary that will be removed.',
      generatedAt: 1700000001000,
      totalSentences: 1,
      totalWords: 6,
    });

    await sums.deleteSummary('doc-to-delete');

    const result = await sums.getSummary('doc-to-delete');
    expect(result).toBeUndefined();
  });

  /* 4. put twice same docId → second put overwrites */
  it('second putSummary for the same docId overwrites the first record', async () => {
    const first: import('../summaries').SummaryRecord = {
      docId: 'doc-overwrite',
      summary: 'Original summary text.',
      generatedAt: 1700000002000,
      totalSentences: 1,
      totalWords: 3,
    };
    const second: import('../summaries').SummaryRecord = {
      docId: 'doc-overwrite',
      summary: 'Updated replacement summary text.',
      generatedAt: 1700000003000,
      totalSentences: 1,
      totalWords: 4,
    };

    await sums.putSummary(first);
    await sums.putSummary(second);

    const found = await sums.getSummary('doc-overwrite');
    expect(found).toBeDefined();
    expect(found!.summary).toBe(second.summary);
    expect(found!.generatedAt).toBe(second.generatedAt);
  });

  /* 5. multiple distinct docIds → each returns its own record independently */
  it('multiple docIds are stored and retrieved independently', async () => {
    const records: import('../summaries').SummaryRecord[] = [
      { docId: 'alpha', summary: 'Summary for alpha document.', generatedAt: 1700000010000, totalSentences: 1, totalWords: 4 },
      { docId: 'beta',  summary: 'Summary for beta document.',  generatedAt: 1700000020000, totalSentences: 1, totalWords: 4 },
      { docId: 'gamma', summary: 'Summary for gamma document.', generatedAt: 1700000030000, totalSentences: 1, totalWords: 4 },
    ];

    for (const r of records) {
      await sums.putSummary(r);
    }

    for (const r of records) {
      const found = await sums.getSummary(r.docId);
      expect(found).toBeDefined();
      expect(found!.docId).toBe(r.docId);
      expect(found!.summary).toBe(r.summary);
      expect(found!.generatedAt).toBe(r.generatedAt);
    }
  });
});
