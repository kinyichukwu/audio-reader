/**
 * src/library.ts — persistent document library manager.
 *
 * This handles the IndexedDB storage for the user's PDF library.
 * Unlike jobs.ts (which handles background synthesis), this stores
 * the actual document text and thumbnails so they survive refreshes.
 */

import { apiUrl, isJsonResponse } from './api';

export interface DocumentRecord {
  id: string;
  name: string;
  textChunks: string[];
  thumbnail: string;
  lastReadIndex: number;
  totalSentences: number;
  addedAt: number;
  updatedAt?: number;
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

/* ------------------------------------------------------------------ */
/* Optional server sync (Mac ↔ Phone shared library)                    */
/* ------------------------------------------------------------------ */
/* All helpers fail silently when offline or running on a static host   */
/* (e.g. Vercel without a Node backend), leaving IndexedDB authoritative.*/

/** Persist a document to the local server so other devices can see it. */
export async function pushDocumentToServer(doc: DocumentRecord): Promise<void> {
  if (typeof fetch === 'undefined') return;
  try {
    await fetch(apiUrl(`/api/library/${encodeURIComponent(doc.id)}`), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...doc, updatedAt: doc.updatedAt ?? Date.now() }),
    });
  } catch { /* offline / static deploy — ignore */ }
}

/** Persist reading position to the local server. */
export async function pushProgressToServer(id: string, lastReadIndex: number): Promise<void> {
  if (typeof fetch === 'undefined') return;
  try {
    await fetch(apiUrl(`/api/library/${encodeURIComponent(id)}/progress`), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lastReadIndex, updatedAt: Date.now() }),
    });
  } catch { /* offline / static deploy — ignore */ }
}

/** Delete a document on the local server (records a tombstone for other devices). */
export async function deleteDocumentFromServer(id: string): Promise<void> {
  if (typeof fetch === 'undefined') return;
  try {
    await fetch(apiUrl(`/api/library/${encodeURIComponent(id)}`), {
      method: 'DELETE',
    });
  } catch { /* offline / static deploy — ignore */ }
}

/**
 * Bi-directionally merge the device's IndexedDB library with the local
 * server's persisted library.
 *
 *   1. Apply server tombstones (remove docs deleted on another device).
 *   2. Pull docs from the server (taking the newer reading position if a
 *      doc exists on both devices).
 *   3. Push local-only docs up to the server so books added on one device
 *      immediately appear on others.
 *
 * Returns the merged, newest-first list. Falls back cleanly to local IDB
 * if no server is reachable.
 */
export async function syncLibraryFromServer(): Promise<DocumentRecord[]> {
  const localDocs = await getAllDocuments();
  if (typeof fetch === 'undefined') return localDocs;

  let serverDocs: DocumentRecord[];
  let deletedIds: string[];
  try {
    const res = await fetch(apiUrl('/api/library'));
    if (!isJsonResponse(res)) return localDocs;
    const body = (await res.json()) as {
      documents?: DocumentRecord[];
      deletedIds?: string[];
    };
    if (!Array.isArray(body.documents)) return localDocs;
    serverDocs = body.documents;
    deletedIds = Array.isArray(body.deletedIds) ? body.deletedIds : [];
  } catch {
    return localDocs;
  }

  const deletedSet = new Set(deletedIds);
  const localById = new Map<string, DocumentRecord>();
  for (const d of localDocs) {
    if (deletedSet.has(d.id)) {
      await deleteDocument(d.id);
    } else {
      localById.set(d.id, d);
    }
  }

  const serverIds = new Set<string>();
  for (const sDoc of serverDocs) {
    if (!sDoc?.id || deletedSet.has(sDoc.id)) continue;
    serverIds.add(sDoc.id);
    const lDoc = localById.get(sDoc.id);
    if (!lDoc) {
      await putDocument(sDoc);
    } else {
      const sTs = sDoc.updatedAt ?? sDoc.addedAt ?? 0;
      const lTs = lDoc.updatedAt ?? lDoc.addedAt ?? 0;
      if (sTs > lTs && sDoc.lastReadIndex !== lDoc.lastReadIndex) {
        await putDocument({ ...lDoc, lastReadIndex: sDoc.lastReadIndex, updatedAt: sDoc.updatedAt });
      } else if (lTs > sTs && lDoc.lastReadIndex !== sDoc.lastReadIndex) {
        void pushProgressToServer(lDoc.id, lDoc.lastReadIndex);
      } else if (sDoc.lastReadIndex > lDoc.lastReadIndex) {
        await putDocument({ ...lDoc, lastReadIndex: sDoc.lastReadIndex, updatedAt: sDoc.updatedAt });
      }
    }
  }

  // Push local-only docs (e.g. uploaded before sync or on another device) to server.
  for (const lDoc of localById.values()) {
    if (!serverIds.has(lDoc.id)) {
      void pushDocumentToServer(lDoc);
    }
  }

  return getAllDocuments();
}
