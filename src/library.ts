/**
 * src/library.ts — persistent document library manager.
 *
 * This handles the IndexedDB storage for the user's PDF library.
 * Unlike jobs.ts (which handles background synthesis), this stores
 * the actual document text and thumbnails so they survive refreshes.
 */

export interface DocumentRecord {
  id: string;
  name: string;
  textChunks: string[];
  thumbnail: string;
  lastReadIndex: number;
  totalSentences: number;
  addedAt: number;
}

const DB_NAME = 'aa-library';
const DB_VERSION = 1;
const STORE_DOCS = 'documents';

let dbPromise: Promise<IDBDatabase> | null = null;

function openDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_DOCS)) {
        db.createObjectStore(STORE_DOCS, { keyPath: 'id' });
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

/** Save or update a document in the library. */
export async function putDocument(doc: DocumentRecord): Promise<void> {
  await idbTx(STORE_DOCS, 'readwrite', (tx) => {
    tx.objectStore(STORE_DOCS).put(doc);
  });
}

/** Get a single document by ID. */
export async function getDocument(id: string): Promise<DocumentRecord | undefined> {
  return idbTx(STORE_DOCS, 'readonly', (tx) =>
    req<DocumentRecord | undefined>(tx.objectStore(STORE_DOCS).get(id) as any),
  );
}

/** Get all documents in the library, sorted by addedAt (newest first). */
export async function getAllDocuments(): Promise<DocumentRecord[]> {
  const docs = await idbTx(STORE_DOCS, 'readonly', (tx) =>
    req<DocumentRecord[]>(tx.objectStore(STORE_DOCS).getAll() as any),
  );
  return docs.sort((a, b) => b.addedAt - a.addedAt);
}

/** Remove a document from the library. */
export async function deleteDocument(id: string): Promise<void> {
  await idbTx(STORE_DOCS, 'readwrite', (tx) => {
    tx.objectStore(STORE_DOCS).delete(id);
  });
}

/** Update only the lastReadIndex for a document. */
export async function updateProgress(id: string, index: number): Promise<void> {
  await idbTx(STORE_DOCS, 'readwrite', async (tx) => {
    const store = tx.objectStore(STORE_DOCS);
    const doc = await req<DocumentRecord | undefined>(store.get(id) as any);
    if (doc) {
      doc.lastReadIndex = index;
      store.put(doc);
    }
  });
}
