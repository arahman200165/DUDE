import { vi } from 'vitest';
import type { CacheRecord, CacheStoreName, SaveSphereCacheBackend } from '../savesphere-read-cache';

/** An in-memory `SaveSphereCacheBackend` for specs (the IndexedDB adapter has its own spec over fake-indexeddb). Every method is a spy; `failWith` makes writes throw. */
export function createFakeCacheBackend() {
  const stores: Record<CacheStoreName, Map<string, CacheRecord>> = { items: new Map(), collections: new Map(), tags: new Map() };
  const state = { destroyed: 0, failWith: null as Error | null };
  const backend: SaveSphereCacheBackend = {
    readAll: vi.fn(async (store: CacheStoreName) => [...stores[store].values()]),
    put: vi.fn(async (store: CacheStoreName, records: readonly CacheRecord[]) => {
      if (state.failWith) throw state.failWith;
      for (const record of records) stores[store].set(record.key, record);
    }),
    remove: vi.fn(async (store: CacheStoreName, keys: readonly string[]) => {
      for (const key of keys) stores[store].delete(key);
    }),
    clear: vi.fn(async () => {
      for (const store of Object.values(stores)) store.clear();
    }),
    destroy: vi.fn(async () => {
      state.destroyed++;
      for (const store of Object.values(stores)) store.clear();
    }),
  };
  return { backend, stores, state };
}
