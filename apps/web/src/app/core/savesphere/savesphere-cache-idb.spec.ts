import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { SAVESPHERE_CACHE_DB_NAME, createIdbCacheBackend, wipeSaveSphereCacheDatabase } from './savesphere-cache-idb';
import { SaveSphereReadCache } from './savesphere-read-cache';
import { item } from './testing/fake-savesphere-port';

const names = async (): Promise<string[]> => (await indexedDB.databases()).map((db) => db.name ?? '');

describe('IndexedDB cache adapter (Milestone 875, chunk B)', () => {
  beforeEach(async () => {
    await wipeSaveSphereCacheDatabase();
  });

  it('round-trips records through the real stores', async () => {
    const cache = new SaveSphereReadCache(createIdbCacheBackend());
    await cache.recordItems([item('a'), item('b', { type: 'file' })]);
    expect((await cache.items()).map((row) => row.id).sort()).toEqual(['a', 'b']);
    await cache.forgetItems(['a']);
    expect((await cache.items()).map((row) => row.id)).toEqual(['b']);
    await cache.clear();
    expect(await cache.items()).toEqual([]);
    expect(await names()).toContain(SAVESPHERE_CACHE_DB_NAME);
  });

  it('wipes the whole database, idempotently, also when there is none', async () => {
    const backend = createIdbCacheBackend();
    await new SaveSphereReadCache(backend).recordItems([item('a')]);
    await backend.destroy();
    expect(await names()).not.toContain(SAVESPHERE_CACHE_DB_NAME);
    await expect(backend.destroy()).resolves.toBeUndefined();
    await expect(wipeSaveSphereCacheDatabase()).resolves.toBeUndefined();
    expect(await names()).not.toContain(SAVESPHERE_CACHE_DB_NAME);
  });

  it('empties the stores first, so the data is gone even when another connection blocks the delete', async () => {
    const backend = createIdbCacheBackend();
    await new SaveSphereReadCache(backend).recordItems([item('a')]);
    // A second connection that never closes (an old tab): the delete is blocked, the stores must already be empty.
    const stubborn = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(SAVESPHERE_CACHE_DB_NAME, 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await wipeSaveSphereCacheDatabase();
    const left = await new Promise<number>((resolve, reject) => {
      const request = stubborn.transaction('items', 'readonly').objectStore('items').count();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    expect(left).toBe(0);
    stubborn.close();
  });

  it('does nothing without IndexedDB', async () => {
    await expect(wipeSaveSphereCacheDatabase(undefined)).resolves.toBeUndefined();
  });
});
