import type { SaveSphereCollection, SaveSphereItem, SaveSphereTag } from '@dude-devtools/contracts/hub';

/**
 * The opt-in, per-browser SaveSphere read cache (Milestone 875, chunk B; PD-172, an amendment of PD-053 for SaveSphere only). It holds list ROWS (the same
 * metadata the library list shows), the collections and the tags, never a document, a passage, an attachment or anything of the vault, and it lives in
 * IndexedDB only, never in the service-worker cache. This file is the cache LOGIC over a small storage interface, so the rules (what may be written, the
 * time to live, the cap) are unit-tested against an in-memory backend while the IndexedDB adapter stays thin.
 */

export type CacheStoreName = 'items' | 'collections' | 'tags';

/** One stored record: `seenAt` is when the Hub last confirmed it to this browser (epoch ms), the one clock for the time to live and the eviction order. */
export interface CacheRecord {
  readonly key: string;
  readonly seenAt: number;
  readonly value: unknown;
}

/** The whole surface the cache needs from a store; the IndexedDB adapter and the in-memory test fake implement it. */
export interface SaveSphereCacheBackend {
  readAll(store: CacheStoreName): Promise<CacheRecord[]>;
  put(store: CacheStoreName, records: readonly CacheRecord[]): Promise<void>;
  remove(store: CacheStoreName, keys: readonly string[]): Promise<void>;
  /** Empties every store (the database stays). */
  clear(): Promise<void>;
  /** Removes the whole database. Idempotent and never throws. */
  destroy(): Promise<void>;
}

/** Entries not confirmed by the Hub for this long are dropped when the cache opens and are never read. */
export const SAVESPHERE_CACHE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
/** Most item rows kept; the least recently confirmed go first. */
export const SAVESPHERE_CACHE_MAX_ITEMS = 500;

/** The only item types that may be written. An allowlist, not a vault blocklist: a type this code has never heard of is refused too. */
const CACHEABLE_TYPES: ReadonlySet<string> = new Set(['note', 'file']);

const isString = (value: unknown): value is string => typeof value === 'string';

/** True for a row shaped like a list row of a cacheable type (a corrupt record, or one written by a newer schema, is dropped on read). */
export function isCacheableItem(value: unknown): value is SaveSphereItem {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    isString(v['id']) && isString(v['title']) && isString(v['type']) && CACHEABLE_TYPES.has(v['type']) && isString(v['createdAt']) && isString(v['updatedAt'])
    && typeof v['pinned'] === 'boolean' && typeof v['archived'] === 'boolean' && typeof v['needsReview'] === 'boolean' && typeof v['revision'] === 'number'
    && Array.isArray(v['tags']) && v['tags'].every(isString) && Array.isArray(v['collectionIds']) && v['collectionIds'].every(isString)
  );
}

const isCollection = (value: unknown): value is SaveSphereCollection => {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return isString(v['id']) && isString(v['name']) && (v['parentId'] === null || isString(v['parentId'])) && typeof v['sort'] === 'number' && (v['trashedAt'] === null || isString(v['trashedAt']));
};

const isTag = (value: unknown): value is SaveSphereTag => {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return isString(v['id']) && isString(v['name']) && typeof v['itemCount'] === 'number';
};

export interface SaveSphereReadCacheOptions {
  readonly now?: () => number;
  readonly ttlMs?: number;
  readonly maxItems?: number;
}

/**
 * Cache logic over a backend. Every method swallows nothing itself (the caller decides what a failure means; write-behind callers ignore it), except that a
 * cache that was `dispose`d (wiped) silently does nothing, so a write that was in flight when the owner signed out cannot bring the data back.
 */
export class SaveSphereReadCache {
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly maxItems: number;
  private opened: Promise<void> | undefined;
  private disposed = false;

  constructor(private readonly backend: SaveSphereCacheBackend, options: SaveSphereReadCacheOptions = {}) {
    this.now = options.now ?? Date.now;
    this.ttlMs = options.ttlMs ?? SAVESPHERE_CACHE_TTL_MS;
    this.maxItems = options.maxItems ?? SAVESPHERE_CACHE_MAX_ITEMS;
  }

  /** Drops every record past the time to live (once; later calls wait for the first). */
  open(): Promise<void> {
    return (this.opened ??= this.purgeExpired());
  }

  /** Stops this instance for good: later writes and reads do nothing. The wipe itself is the backend's `destroy`. */
  dispose(): void {
    this.disposed = true;
  }

  private expired(record: CacheRecord): boolean {
    return record.seenAt < this.now() - this.ttlMs;
  }

  private async purgeExpired(): Promise<void> {
    for (const store of ['items', 'collections', 'tags'] as const) {
      const stale = (await this.backend.readAll(store)).filter((record) => this.expired(record)).map((record) => record.key);
      if (stale.length > 0 && !this.disposed) await this.backend.remove(store, stale);
    }
  }

  private async live(store: CacheStoreName): Promise<CacheRecord[]> {
    if (this.disposed) return [];
    await this.open();
    return (await this.backend.readAll(store)).filter((record) => !this.expired(record));
  }

  /**
   * Remembers the rows the Hub just confirmed. A trashed row is removed instead (the trash is never cached), and a row of any type outside the allowlist, the
   * vault above all, is refused: it is not written and, if a record with that id exists, it is removed. Returns how many rows were stored. The cap evicts the
   * least recently confirmed rows.
   */
  async recordItems(items: readonly SaveSphereItem[]): Promise<number> {
    if (this.disposed) return 0;
    await this.open();
    const seenAt = this.now();
    const keep: CacheRecord[] = [];
    const drop: string[] = [];
    for (const item of items) {
      if (item.trashedAt === null && isCacheableItem(item)) keep.push({ key: item.id, seenAt, value: item });
      else drop.push(item.id);
    }
    if (this.disposed) return 0;
    if (drop.length > 0) await this.backend.remove('items', drop);
    if (keep.length > 0) await this.backend.put('items', keep);
    await this.enforceCap();
    return keep.length;
  }

  /** Forgets rows (trashed or purged elsewhere). */
  async forgetItems(ids: readonly string[]): Promise<void> {
    if (this.disposed || ids.length === 0) return;
    await this.backend.remove('items', ids);
  }

  /** Forgets every row (a purge cannot say which rows it removed, and a purged note must not outlive the purge here). */
  async forgetAllItems(): Promise<void> {
    if (this.disposed) return;
    const keys = (await this.backend.readAll('items')).map((record) => record.key);
    if (keys.length > 0) await this.backend.remove('items', keys);
  }

  private async enforceCap(): Promise<void> {
    if (this.disposed) return;
    const all = await this.backend.readAll('items');
    if (all.length <= this.maxItems) return;
    const oldest = [...all].sort((a, b) => a.seenAt - b.seenAt || a.key.localeCompare(b.key)).slice(0, all.length - this.maxItems);
    await this.backend.remove('items', oldest.map((record) => record.key));
  }

  /** Replaces the cached collections with the Hub's current list (a snapshot: a collection deleted elsewhere must not linger). */
  async replaceCollections(collections: readonly SaveSphereCollection[]): Promise<void> {
    await this.replace('collections', collections.map((collection) => ({ key: collection.id, value: collection })));
  }

  /** Replaces the cached tags with the Hub's current list. */
  async replaceTags(tags: readonly SaveSphereTag[]): Promise<void> {
    await this.replace('tags', tags.map((tag) => ({ key: tag.id, value: tag })));
  }

  private async replace(store: 'collections' | 'tags', entries: readonly { key: string; value: unknown }[]): Promise<void> {
    if (this.disposed) return;
    await this.open();
    const seenAt = this.now();
    const incoming = new Set(entries.map((entry) => entry.key));
    const gone = (await this.backend.readAll(store)).map((record) => record.key).filter((key) => !incoming.has(key));
    if (this.disposed) return;
    if (gone.length > 0) await this.backend.remove(store, gone);
    if (entries.length > 0) await this.backend.put(store, entries.map((entry) => ({ key: entry.key, seenAt, value: entry.value })));
  }

  /** Every readable item row, never past the time to live. */
  async items(): Promise<SaveSphereItem[]> {
    return (await this.live('items')).map((record) => record.value).filter(isCacheableItem);
  }

  async collections(): Promise<SaveSphereCollection[]> {
    return (await this.live('collections')).map((record) => record.value).filter(isCollection);
  }

  async tags(): Promise<SaveSphereTag[]> {
    return (await this.live('tags')).map((record) => record.value).filter(isTag);
  }

  /** Empties the cache but keeps the database ("Clear cached copy now"). */
  async clear(): Promise<void> {
    await this.backend.clear();
  }
}
