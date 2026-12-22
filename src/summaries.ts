/**
 * src/summaries.ts — persistent AI summary store.
 *
 * Stores one summary record per document, keyed by docId.
 */

import { createIdbClient, idbReq } from './idb';

export interface SummaryRecord {
  docId: string;
  summary: string;
  generatedAt: number;
  totalSentences: number;
  totalWords: number;
}

const DB_NAME = 'aa-summaries';
const DB_VERSION = 1;
const STORE_SUMMARIES = 'summaries';

const db = createIdbClient(DB_NAME, DB_VERSION, (database) => {
  if (!database.objectStoreNames.contains(STORE_SUMMARIES)) {
    database.createObjectStore(STORE_SUMMARIES, { keyPath: 'docId' });
  }
});

/** Save or update a summary record. */
export async function putSummary(record: SummaryRecord): Promise<void> {
  await db.tx(STORE_SUMMARIES, 'readwrite', (tx) => {
    tx.objectStore(STORE_SUMMARIES).put(record);
  });
}

/** Get a summary for a given document ID. */
export async function getSummary(docId: string): Promise<SummaryRecord | undefined> {
  return db.tx(STORE_SUMMARIES, 'readonly', (tx) =>
    idbReq<SummaryRecord | undefined>(
      tx.objectStore(STORE_SUMMARIES).get(docId) as IDBRequest<SummaryRecord | undefined>,
    ),
  );
}

/** Delete a cached summary (to allow regeneration). */
export async function deleteSummary(docId: string): Promise<void> {
  await db.tx(STORE_SUMMARIES, 'readwrite', (tx) => {
    tx.objectStore(STORE_SUMMARIES).delete(docId);
  });
}
