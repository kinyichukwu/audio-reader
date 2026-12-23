/**
 * src/library.ts — persistent document library manager.
 *
 * This handles the IndexedDB storage for the user's PDF library.
 * Unlike jobs.ts (which handles background synthesis), this stores
 * the actual document text and thumbnails so they survive refreshes.
 */

import { apiUrl, isJsonResponse } from './api';
import { createIdbClient, idbReq } from './idb';
import type { ChapterInfo, DocumentSourceType } from './types';

export interface DocumentRecord {
  id: string;
  name: string;
  textChunks: string[];
  thumbnail: string;
  lastReadIndex: number;
  totalSentences: number;
  addedAt: number;
  updatedAt?: number;
  chapters?: ChapterInfo[];
  /** Sorted sentence indices (0-based) that begin a new paragraph (typically includes 0). */
  paragraphBreaks?: number[];
  sourceType?: DocumentSourceType;
  sourceUrl?: string;
}

const DB_NAME = 'aa-library';
const DB_VERSION = 1;
const STORE_DOCS = 'documents';

const db = createIdbClient(DB_NAME, DB_VERSION, (database) => {
  if (!database.objectStoreNames.contains(STORE_DOCS)) {
    database.createObjectStore(STORE_DOCS, { keyPath: 'id' });
  }
});

/** Save or update a document in the library. */
export async function putDocument(doc: DocumentRecord): Promise<void> {
  await db.tx(STORE_DOCS, 'readwrite', (tx) => {
    tx.objectStore(STORE_DOCS).put(doc);
  });
}

/** Get a single document by ID. */
export async function getDocument(id: string): Promise<DocumentRecord | undefined> {
  return db.tx(STORE_DOCS, 'readonly', (tx) =>
    idbReq<DocumentRecord | undefined>(
      tx.objectStore(STORE_DOCS).get(id) as IDBRequest<DocumentRecord | undefined>,
    ),
  );
}

/** Get all documents in the library, sorted by addedAt (newest first). */
export async function getAllDocuments(): Promise<DocumentRecord[]> {
  const docs = await db.tx(STORE_DOCS, 'readonly', (tx) =>
    idbReq<DocumentRecord[]>(tx.objectStore(STORE_DOCS).getAll() as IDBRequest<DocumentRecord[]>),
  );
  return docs.sort((a, b) => b.addedAt - a.addedAt);
}

/** Remove a document from the library. */
export async function deleteDocument(id: string): Promise<void> {
  await db.tx(STORE_DOCS, 'readwrite', (tx) => {
    tx.objectStore(STORE_DOCS).delete(id);
  });
}

/** Update only the lastReadIndex for a document. */
export async function updateProgress(id: string, index: number): Promise<void> {
  await db.tx(STORE_DOCS, 'readwrite', async (tx) => {
    const store = tx.objectStore(STORE_DOCS);
    const doc = await idbReq<DocumentRecord | undefined>(
      store.get(id) as IDBRequest<DocumentRecord | undefined>,
    );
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

function mergeDocMetadata(primary: DocumentRecord, fallback: DocumentRecord): DocumentRecord {
  const chapters = primary.chapters ?? fallback.chapters;
  const paragraphBreaks = primary.paragraphBreaks ?? fallback.paragraphBreaks;
  const sourceType = primary.sourceType ?? fallback.sourceType;
  const sourceUrl = primary.sourceUrl ?? fallback.sourceUrl;

  return {
    ...primary,
    ...(chapters !== undefined ? { chapters } : {}),
    ...(paragraphBreaks !== undefined ? { paragraphBreaks } : {}),
    ...(sourceType !== undefined ? { sourceType } : {}),
    ...(sourceUrl !== undefined ? { sourceUrl } : {}),
  };
}

function hasExtraMetadata(source: DocumentRecord, target: DocumentRecord): boolean {
  return (
    (source.chapters !== undefined && target.chapters === undefined) ||
    (source.paragraphBreaks !== undefined && target.paragraphBreaks === undefined) ||
    (source.sourceType !== undefined && target.sourceType === undefined) ||
    (source.sourceUrl !== undefined && target.sourceUrl === undefined)
  );
}

/**
 * Bi-directionally merge the device's IndexedDB library with the local
 * server's persisted library.
 *
 *   1. Apply server tombstones (remove docs deleted on another device).
 *   2. Pull docs from the server (taking the newer reading position if a
 *      doc exists on both devices, while preserving structural metadata).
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
      if (sTs > lTs) {
        if (sDoc.lastReadIndex !== lDoc.lastReadIndex || hasExtraMetadata(sDoc, lDoc)) {
          const merged = mergeDocMetadata(
            { ...lDoc, lastReadIndex: sDoc.lastReadIndex, updatedAt: sDoc.updatedAt },
            sDoc,
          );
          // Prefer server's newer metadata when available
          if (sDoc.chapters !== undefined) merged.chapters = sDoc.chapters;
          if (sDoc.paragraphBreaks !== undefined) merged.paragraphBreaks = sDoc.paragraphBreaks;
          if (sDoc.sourceType !== undefined) merged.sourceType = sDoc.sourceType;
          if (sDoc.sourceUrl !== undefined) merged.sourceUrl = sDoc.sourceUrl;
          await putDocument(merged);
        }
      } else if (lTs > sTs) {
        if (hasExtraMetadata(sDoc, lDoc)) {
          await putDocument(mergeDocMetadata(lDoc, sDoc));
        }
        if (lDoc.lastReadIndex !== sDoc.lastReadIndex) {
          void pushProgressToServer(lDoc.id, lDoc.lastReadIndex);
        }
      } else {
        const nextIndex = Math.max(sDoc.lastReadIndex, lDoc.lastReadIndex);
        if (nextIndex !== lDoc.lastReadIndex || hasExtraMetadata(sDoc, lDoc)) {
          const merged = mergeDocMetadata(
            { ...lDoc, lastReadIndex: nextIndex, updatedAt: sDoc.updatedAt ?? lDoc.updatedAt },
            sDoc,
          );
          await putDocument(merged);
        }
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
