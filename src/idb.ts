/**
 * src/idb.ts — Minimal typed IndexedDB helpers shared by library, summaries,
 * and jobs stores. Eliminates repeated boilerplate and unsafe `any` casts.
 */

export interface IdbClient {
  open(): Promise<IDBDatabase>;
  tx<T>(
    stores: string | string[],
    mode: IDBTransactionMode,
    fn: (tx: IDBTransaction) => Promise<T> | T,
  ): Promise<T>;
}

/** Wrap an IDBRequest in a typed Promise. */
export function idbReq<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** Delete every record matching a key range inside an open readwrite store. */
export function idbDeleteRange(store: IDBObjectStore, range: IDBKeyRange): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const cur = store.openCursor(range);
    cur.onsuccess = () => {
      const c = cur.result;
      if (!c) {
        resolve();
        return;
      }
      c.delete();
      c.continue();
    };
    cur.onerror = () => reject(cur.error);
  });
}

/** Create a lazily-opened IndexedDB handle for one database name/version. */
export function createIdbClient(
  dbName: string,
  version: number,
  onUpgrade: (db: IDBDatabase) => void,
): IdbClient {
  let dbPromise: Promise<IDBDatabase> | null = null;

  function open(): Promise<IDBDatabase> {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(dbName, version);
      req.onupgradeneeded = () => onUpgrade(req.result);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }

  function tx<T>(
    stores: string | string[],
    mode: IDBTransactionMode,
    fn: (tx: IDBTransaction) => Promise<T> | T,
  ): Promise<T> {
    return open().then(
      (db) =>
        new Promise<T>((resolve, reject) => {
          const transaction = db.transaction(stores, mode);
          let result: T;
          transaction.oncomplete = () => resolve(result);
          transaction.onerror = () => reject(transaction.error);
          transaction.onabort = () => reject(transaction.error);
          Promise.resolve(fn(transaction))
            .then((r) => {
              result = r;
            })
            .catch(reject);
        }),
    );
  }

  return { open, tx };
}
