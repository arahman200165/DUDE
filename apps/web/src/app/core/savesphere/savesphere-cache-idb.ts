import { openDatabase, promisifyRequest, promisifyTransaction } from '../storage/indexed-db';
import type { CacheRecord, CacheStoreName, SaveSphereCacheBackend } from './savesphere-read-cache';

/** The cache's own database (Milestone 875, chunk B; PD-172). Sign-out and the device reset delete it by this name, see `KNOWN_INDEXED_DB_NAMES`. */
export const SAVESPHERE_CACHE_DB_NAME = 'dude-devtools:v1:savesphere-cache';
const DB_VERSION = 1;
const STORES: readonly CacheStoreName[] = ['items', 'collections', 'tags'];

function upgrade(db: IDBDatabase): void {
  for (const name of STORES) if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath: 'key' });
}

/** `indexedDB.deleteDatabase` as a promise; `blocked` resolves too (the delete finishes once the other connections close, and the stores were emptied first). */
function deleteByName(factory: IDBFactory, name: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const request = factory.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onblocked = () => resolve();
    request.onerror = () => reject(request.error);
  });
}

async function clearStores(db: IDBDatabase): Promise<void> {
  const tx = db.transaction([...STORES], 'readwrite');
  for (const name of STORES) tx.objectStore(name).clear();
  await promisifyTransaction(tx);
}

/**
 * Wipes the cache database: empties every store first (so the data is gone even when another tab holds the database open and the delete has to wait), then
 * deletes the database. Idempotent, safe when the database or IndexedDB does not exist, and it never throws; a failed step is skipped, not reported.
 */
export async function wipeSaveSphereCacheDatabase(factory: IDBFactory | undefined = typeof indexedDB === 'undefined' ? undefined : indexedDB): Promise<void> {
  if (factory === undefined) return;
  try {
    // Only open what exists: opening an absent database would create it just to delete it again.
    const known = typeof factory.databases === 'function' ? await factory.databases().catch(() => undefined) : undefined;
    if (known === undefined || known.some((db) => db.name === SAVESPHERE_CACHE_DB_NAME)) {
      const db = await openDatabase(SAVESPHERE_CACHE_DB_NAME, DB_VERSION, upgrade);
      try {
        await clearStores(db);
      } finally {
        db.close();
      }
    }
  } catch {
    // fall through to the delete
  }
  try {
    await deleteByName(factory, SAVESPHERE_CACHE_DB_NAME);
  } catch {
    // nothing more to do
  }
}

/** The thin IndexedDB adapter of the cache backend: one object store per kind, keyed by `key`. A failed open is not remembered, so the next call retries. */
export function createIdbCacheBackend(): SaveSphereCacheBackend {
  let dbPromise: Promise<IDBDatabase> | null = null;

  const getDb = (): Promise<IDBDatabase> => {
    if (dbPromise === null) {
      const opened = openDatabase(SAVESPHERE_CACHE_DB_NAME, DB_VERSION, upgrade).then((db) => {
        // Let a delete (a wipe in this or another tab) proceed instead of blocking on this handle.
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        return db;
      });
      opened.catch(() => {
        dbPromise = null;
      });
      dbPromise = opened;
    }
    return dbPromise;
  };

  return {
    async readAll(store) {
      const db = await getDb();
      return (await promisifyRequest(db.transaction(store, 'readonly').objectStore(store).getAll())) as CacheRecord[];
    },
    async put(store, records) {
      const db = await getDb();
      const tx = db.transaction(store, 'readwrite');
      for (const record of records) tx.objectStore(store).put(record);
      await promisifyTransaction(tx);
    },
    async remove(store, keys) {
      const db = await getDb();
      const tx = db.transaction(store, 'readwrite');
      for (const key of keys) tx.objectStore(store).delete(key);
      await promisifyTransaction(tx);
    },
    async clear() {
      await clearStores(await getDb());
    },
    async destroy() {
      const pending = dbPromise;
      dbPromise = null;
      if (pending !== null) (await pending.catch(() => undefined))?.close();
      await wipeSaveSphereCacheDatabase();
    },
  };
}
