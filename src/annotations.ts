/**
 * src/annotations.ts — persistent sentence-level bookmarks, highlights, and notes.
 *
 * Stores annotations in IndexedDB (`aa-annotations`, store `annotations`,
 * index `by_doc` on `docId`) with optional bi-directional server sync via
 * `/api/annotations/:docId` and Markdown export.
 */

import { apiUrl, isJsonResponse } from './api';
import { createIdbClient, idbReq } from './idb';
import type { DocumentRecord } from './library';

export type AnnotationKind = 'bookmark' | 'highlight' | 'note';

export interface AnnotationRecord {
  id: string;
  docId: string;
  sentenceIndex: number;
  kind: AnnotationKind;
  color?: string;
  note?: string;
  sentenceText: string;
  chapterTitle?: string;
  createdAt: number;
  updatedAt: number;
}

const DB_NAME = 'aa-annotations';
const DB_VERSION = 1;
const STORE_ANNOTATIONS = 'annotations';
const INDEX_BY_DOC = 'by_doc';

const db = createIdbClient(DB_NAME, DB_VERSION, (database) => {
  if (!database.objectStoreNames.contains(STORE_ANNOTATIONS)) {
    const store = database.createObjectStore(STORE_ANNOTATIONS, { keyPath: 'id' });
    store.createIndex(INDEX_BY_DOC, 'docId', { unique: false });
  }
});

function sortAnnotations(items: AnnotationRecord[]): AnnotationRecord[] {
  return [...items].sort(
    (a, b) => a.sentenceIndex - b.sentenceIndex || a.createdAt - b.createdAt,
  );
}

/** List all annotations for a document, sorted by sentenceIndex ascending. */
export async function listAnnotationsForDoc(docId: string): Promise<AnnotationRecord[]> {
  const items = await db.tx(STORE_ANNOTATIONS, 'readonly', (tx) => {
    const index = tx.objectStore(STORE_ANNOTATIONS).index(INDEX_BY_DOC);
    return idbReq<AnnotationRecord[]>(
      index.getAll(IDBKeyRange.only(docId)) as IDBRequest<AnnotationRecord[]>,
    );
  });
  return sortAnnotations(items);
}

/** Insert or update an annotation record in IndexedDB. */
export async function upsertAnnotation(record: AnnotationRecord): Promise<void> {
  await db.tx(STORE_ANNOTATIONS, 'readwrite', (tx) => {
    tx.objectStore(STORE_ANNOTATIONS).put(record);
  });
}

/** Delete a single annotation by ID from IndexedDB. */
export async function deleteAnnotation(id: string): Promise<void> {
  await db.tx(STORE_ANNOTATIONS, 'readwrite', (tx) => {
    tx.objectStore(STORE_ANNOTATIONS).delete(id);
  });
}

/** Delete all annotations belonging to a document from IndexedDB. */
export async function deleteAnnotationsForDoc(docId: string): Promise<void> {
  await db.tx(STORE_ANNOTATIONS, 'readwrite', (tx) => {
    const index = tx.objectStore(STORE_ANNOTATIONS).index(INDEX_BY_DOC);
    return new Promise<void>((resolve, reject) => {
      const cursorReq = index.openCursor(IDBKeyRange.only(docId));
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) {
          resolve();
          return;
        }
        cursor.delete();
        cursor.continue();
      };
      cursorReq.onerror = () => reject(cursorReq.error);
    });
  });
}

/* ------------------------------------------------------------------ */
/* Optional server sync                                                */
/* ------------------------------------------------------------------ */

/** Persist an annotation to the local server (fails silently offline). */
export async function pushAnnotationToServer(record: AnnotationRecord): Promise<void> {
  if (typeof fetch === 'undefined') return;
  try {
    await fetch(
      apiUrl(`/api/annotations/${encodeURIComponent(record.docId)}/${encodeURIComponent(record.id)}`),
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(record),
      },
    );
  } catch { /* offline / static deploy — ignore */ }
}

/** Delete an annotation on the local server (records a tombstone). */
export async function deleteAnnotationFromServer(docId: string, id: string): Promise<void> {
  if (typeof fetch === 'undefined') return;
  try {
    await fetch(
      apiUrl(`/api/annotations/${encodeURIComponent(docId)}/${encodeURIComponent(id)}`),
      {
        method: 'DELETE',
      },
    );
  } catch { /* offline / static deploy — ignore */ }
}

/**
 * Bi-directionally merge annotations for a document between IndexedDB
 * and `/api/annotations/:docId` using tombstones and `updatedAt` timestamps.
 */
export async function syncAnnotationsForDoc(docId: string): Promise<AnnotationRecord[]> {
  const localItems = await listAnnotationsForDoc(docId);
  if (typeof fetch === 'undefined') return localItems;

  let serverItems: AnnotationRecord[];
  let deletedIds: string[];
  try {
    const res = await fetch(apiUrl(`/api/annotations/${encodeURIComponent(docId)}`));
    if (!isJsonResponse(res)) return localItems;
    const body = (await res.json()) as {
      annotations?: AnnotationRecord[];
      deletedIds?: string[];
    };
    if (!Array.isArray(body.annotations)) return localItems;
    serverItems = body.annotations;
    deletedIds = Array.isArray(body.deletedIds) ? body.deletedIds : [];
  } catch {
    return localItems;
  }

  const deletedSet = new Set(deletedIds);
  const localById = new Map<string, AnnotationRecord>();
  for (const item of localItems) {
    if (deletedSet.has(item.id)) {
      await deleteAnnotation(item.id);
    } else {
      localById.set(item.id, item);
    }
  }

  const serverIds = new Set<string>();
  for (const sItem of serverItems) {
    if (!sItem?.id || deletedSet.has(sItem.id)) continue;
    serverIds.add(sItem.id);
    const lItem = localById.get(sItem.id);
    if (!lItem) {
      await upsertAnnotation({ ...sItem, docId });
    } else {
      const sTs = sItem.updatedAt ?? sItem.createdAt ?? 0;
      const lTs = lItem.updatedAt ?? lItem.createdAt ?? 0;
      if (sTs > lTs) {
        await upsertAnnotation({ ...sItem, docId });
      } else if (lTs > sTs) {
        void pushAnnotationToServer(lItem);
      }
    }
  }

  for (const lItem of localById.values()) {
    if (!serverIds.has(lItem.id)) {
      void pushAnnotationToServer(lItem);
    }
  }

  return listAnnotationsForDoc(docId);
}

const KIND_LABELS: Record<AnnotationKind, string> = {
  bookmark: 'Bookmark',
  highlight: 'Highlight',
  note: 'Note',
};

/** Export a document's annotations as clean Markdown sorted by sentence order. */
export function exportAnnotationsMarkdown(
  doc: DocumentRecord,
  annotations: AnnotationRecord[],
): string {
  const title = doc.name.replace(/\.(pdf|epub)$/i, '');
  const sorted = sortAnnotations(annotations);
  const lines: string[] = [`# ${title} — Annotations`];

  if (sorted.length === 0) {
    lines.push('', 'No annotations yet.');
    return `${lines.join('\n')}\n`;
  }

  for (const item of sorted) {
    const label = KIND_LABELS[item.kind] ?? 'Annotation';
    const chapterSuffix = item.chapterTitle ? ` · ${item.chapterTitle}` : '';
    lines.push('', `## ${label} · Sentence ${item.sentenceIndex + 1}${chapterSuffix}`);

    const quoted = item.sentenceText
      .trim()
      .split(/\r?\n/)
      .map((line) => `> ${line}`)
      .join('\n');
    lines.push('', quoted);

    if (item.note && item.note.trim()) {
      lines.push('', item.note.trim());
    }
  }

  return `${lines.join('\n')}\n`;
}
