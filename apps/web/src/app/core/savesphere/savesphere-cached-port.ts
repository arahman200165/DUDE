import type { SaveSphereItem } from '@dude-devtools/contracts/hub';
import {
  buildCollectionTree, flattenTree, queryCachedItems, queryCachedNeedsReview, searchCachedItems,
} from './savesphere-offline-query';
import { mapSaveSphereError } from './savesphere-errors';
import type { SaveSphereReadCache } from './savesphere-read-cache';
import type { SaveSpherePort } from './savesphere.port';

/** What the caching port needs from its owner (the Angular service in the app, a plain fake in specs). */
export interface SaveSphereCacheController {
  /** The open cache, or null while the owner has not opted in (or this browser has no IndexedDB). Reads and writes are skipped when null. */
  cache(): SaveSphereReadCache | null;
  /** Says whether what is on screen came from the cache (true) or from the Hub (false). */
  setOffline(offline: boolean): void;
  /** Wipes the whole cache database. Never throws. */
  wipe(): Promise<void>;
}

/** Fire and forget: a cache failure must never reach the screen or turn a good Hub answer into an error. */
function behind(work: Promise<unknown> | undefined): void {
  work?.catch(() => undefined);
}

/**
 * The Hub-web port with the opt-in read cache laid around it (Milestone 875, chunk B; PD-172). Four rules:
 *
 * 1. **Online answers refresh the cache write-behind** (list rows, Needs review, the collection tree, the tags, an item the owner just changed) and failures of
 *    that are swallowed. A trashed row is removed from the cache and a purge empties the cached rows.
 * 2. **Only "the Hub did not answer" reads from the cache** (kind `unreachable`: network, 5xx, 429). An auth error, a refusal or a conflict is the Hub speaking
 *    and is never papered over with old data. A request for a later page, the trash, or anything the cache does not hold throws the original error.
 * 3. **A 401 wipes the cache** (kind `unauthorized`), on any call, before the error leaves.
 * 4. **Writes are never served from the cache and never queued** (the capture queue is 32-SS3): they go to the Hub or fail as before.
 *
 * `setOffline(true)` is called whenever an answer came from the cache and `setOffline(false)` when one came from the Hub, so the page can say so honestly.
 */
export function withSaveSphereReadCache(inner: SaveSpherePort, controller: SaveSphereCacheController): SaveSpherePort {
  const guarded = { ...inner } as Record<string, unknown>;
  for (const [name, member] of Object.entries(inner)) {
    if (typeof member !== 'function') continue;
    guarded[name] = async (...args: unknown[]) => {
      try {
        return await (member as (...a: unknown[]) => Promise<unknown>).apply(inner, args);
      } catch (error) {
        if (mapSaveSphereError(error).kind === 'unauthorized') await controller.wipe();
        throw error;
      }
    };
  }
  const port = guarded as unknown as SaveSpherePort;

  const online = (): void => controller.setOffline(false);
  /** The cache to read from when `error` means the Hub is down, else null. */
  const readableAfter = (error: unknown): SaveSphereReadCache | null => (mapSaveSphereError(error).kind === 'unreachable' ? controller.cache() : null);
  const remember = (items: readonly SaveSphereItem[]): void => behind(controller.cache()?.recordItems(items));

  return {
    ...port,

    async listItems(options) {
      try {
        const page = await port.listItems(options);
        online();
        remember(page.items);
        return page;
      } catch (error) {
        const cache = readableAfter(error);
        if (cache === null || options?.cursor !== undefined || (options?.trashed !== undefined && options.trashed !== false)) throw error;
        const [items, collections] = await Promise.all([cache.items(), cache.collections()]).catch(() => [[], []] as const);
        if (items.length === 0) throw error;
        controller.setOffline(true);
        return queryCachedItems(items, collections, options);
      }
    },

    async listNeedsReview(page) {
      try {
        const result = await port.listNeedsReview(page);
        online();
        remember(result.items);
        return result;
      } catch (error) {
        const cache = readableAfter(error);
        if (cache === null || page?.cursor !== undefined) throw error;
        const items = await cache.items().catch(() => []);
        if (items.length === 0) throw error;
        controller.setOffline(true);
        return queryCachedNeedsReview(items, page?.limit);
      }
    },

    async collectionTree() {
      try {
        const tree = await port.collectionTree();
        online();
        behind(controller.cache()?.replaceCollections(flattenTree(tree.collections)));
        return tree;
      } catch (error) {
        const cache = readableAfter(error);
        if (cache === null) throw error;
        const collections = await cache.collections().catch(() => []);
        if (collections.length === 0) throw error;
        controller.setOffline(true);
        return { collections: buildCollectionTree(collections) };
      }
    },

    async listTags() {
      try {
        const response = await port.listTags();
        online();
        behind(controller.cache()?.replaceTags(response.tags));
        return response;
      } catch (error) {
        const cache = readableAfter(error);
        if (cache === null) throw error;
        const tags = await cache.tags().catch(() => []);
        if (tags.length === 0) throw error;
        controller.setOffline(true);
        return { tags };
      }
    },

    async search(q, options) {
      try {
        const response = await port.search(q, options);
        online();
        return response;
      } catch (error) {
        const cache = readableAfter(error);
        if (cache === null) throw error;
        const [items, collections] = await Promise.all([cache.items(), cache.collections()]).catch(() => [[], []] as const);
        if (items.length === 0) throw error;
        controller.setOffline(true);
        return searchCachedItems(items, collections, q, options);
      }
    },

    async getItem(id) {
      const item = await port.getItem(id);
      online();
      remember([item]);
      return item;
    },

    async createItem(body) {
      const item = await port.createItem(body);
      remember([item]);
      return item;
    },

    async updateItem(id, body) {
      const result = await port.updateItem(id, body);
      remember([result.item]);
      return result;
    },

    async trashItem(id) {
      const item = await port.trashItem(id);
      behind(controller.cache()?.forgetItems([id]));
      return item;
    },

    async restoreItem(id) {
      const item = await port.restoreItem(id);
      remember([item]);
      return item;
    },

    async resolveReview(id) {
      const item = await port.resolveReview(id);
      remember([item]);
      return item;
    },

    async purge(request) {
      const result = await port.purge(request);
      // The purge cannot say which rows it removed: a note deleted for good must not outlive the purge here.
      behind(controller.cache()?.forgetAllItems());
      return result;
    },
  };
}
