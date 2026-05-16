/**
 * src/summaries.ts — persistent AI summary store.
 *
 * Stores one summary record per document, keyed by docId.
 * Follows the same IndexedDB pattern as src/library.ts.
 */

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

let dbPromise: Promise<IDBDatabase> | null = null;

function openDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_SUMMARIES)) {
        db.createObjectStore(STORE_SUMMARIES, { keyPath: 'docId' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function idbTx<T>(
  stores: string | string[],
  mode: IDBTransactionMode,
  fn: (tx: IDBTransaction) => Promise<T> | T,
): Promise<T> {
  return openDB().then((db) => new Promise<T>((resolve, reject) => {
    const tx = db.transaction(stores, mode);
    let result: T;
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
    Promise.resolve(fn(tx)).then((r) => { result = r as T; }).catch(reject);
  }));
}

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

/** Save or update a summary record. */
export async function putSummary(record: SummaryRecord): Promise<void> {
  await idbTx(STORE_SUMMARIES, 'readwrite', (tx) => {
    tx.objectStore(STORE_SUMMARIES).put(record);
  });
}

/** Get a summary for a given document ID. */
export async function getSummary(docId: string): Promise<SummaryRecord | undefined> {
  return idbTx(STORE_SUMMARIES, 'readonly', (tx) =>
    req<SummaryRecord | undefined>(
      tx.objectStore(STORE_SUMMARIES).get(docId) as IDBRequest<SummaryRecord | undefined>,
    ),
  );
}

/** Delete a cached summary (to allow regeneration). */
export async function deleteSummary(docId: string): Promise<void> {
  await idbTx(STORE_SUMMARIES, 'readwrite', (tx) => {
    tx.objectStore(STORE_SUMMARIES).delete(docId);
  });
}
