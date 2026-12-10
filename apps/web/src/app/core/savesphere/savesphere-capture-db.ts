import { openDatabase, promisifyTransaction } from '../storage/indexed-db';

/**
 * The capture queue's database name, version and wipe (32-SS3, Milestone 900), split out of `savesphere-capture-queue-store.ts` so the sign-out flow and Clear all data (both in the initial bundle)
 * can name and wipe the database without importing the store, the queue and the runner, which load on demand (`savesphere-capture-queue.lazy.ts`).
 */
export const SAVESPHERE_CAPTURE_DB_NAME = 'dude-devtools:v1:savesphere-capture';
export const SAVESPHERE_CAPTURE_DB_VERSION = 1;
const DB_VERSION = SAVESPHERE_CAPTURE_DB_VERSION;

/**
 * Wipes the capture database: empties the stores first (so the data is gone even when another tab holds the database open and the delete has to wait), then deletes it. Idempotent, safe when the
 * database or IndexedDB does not exist, and it never throws. Called by Clear all data and by the queue's own wipe.
 */
export async function wipeSaveSphereCaptureDatabase(factory: IDBFactory | undefined = typeof indexedDB === 'undefined' ? undefined : indexedDB): Promise<void> {
  if (factory === undefined) return;
  try {
    // Only open what exists: opening an absent database would create it just to delete it again.
    const known = typeof factory.databases === 'function' ? await factory.databases().catch(() => undefined) : undefined;
    if (known === undefined || known.some((db) => db.name === SAVESPHERE_CAPTURE_DB_NAME)) {
      const db = await openDatabase(SAVESPHERE_CAPTURE_DB_NAME, DB_VERSION, () => undefined);
      try {
        const names = ['captures', 'files', 'keys'].filter((name) => db.objectStoreNames.contains(name));
        if (names.length > 0) {
          const tx = db.transaction(names, 'readwrite');
          for (const name of names) tx.objectStore(name).clear();
          await promisifyTransaction(tx);
        }
      } finally {
        db.close();
      }
    }
  } catch {
    // fall through to the delete
  }
  try {
    await new Promise<void>((resolve, reject) => {
      const request = factory.deleteDatabase(SAVESPHERE_CAPTURE_DB_NAME);
      request.onsuccess = () => resolve();
      request.onblocked = () => resolve();
      request.onerror = () => reject(request.error);
    });
  } catch {
    // nothing more to do
  }
}
