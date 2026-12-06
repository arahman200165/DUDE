import { signal, type Signal } from '@angular/core';
import type { DesktopHubResult, DesktopSaveSphereBridge } from '@dude/contracts/shared/models/platform-bridge.model';
import type { SaveSphereLocalStatus } from '@dude/contracts';
import { SaveSphereError, type SaveSphereCapabilities, type SaveSpherePort } from './savesphere.port';
import {
  NEEDS_HUB_MESSAGE, buildCollectionTree, filterTrashed, localToAttachment, localToBacklink, localToCollection, localToHit, localToItem, localToLink, localToTag, mapReplicaError, pageOf,
  toLocalFilter, toLocalSearchOptions,
} from './savesphere-replica-map';

/** The desktop port plus what the replica screens (Milestone 878 chunk B2) read: the live replica status. Never part of the shared port. */
export interface DesktopSaveSpherePort extends SaveSpherePort {
  /** The replica's last known status (null until the first answer); updated by the Agent's pushed `statusChanged` events. */
  readonly replicaStatus: Signal<SaveSphereLocalStatus | null>;
  /** Reads the status again now. */
  refreshStatus(): Promise<void>;
}

export interface DesktopSaveSphereOptions {
  /** Looked up per call: the bridge may appear after preload, and an absent one makes the destination unavailable. */
  readonly bridge: () => DesktopSaveSphereBridge | undefined;
  /** Loads the Yjs applier lazily (never a static import: Yjs stays out of the eager chunk). Tests pass a stub. */
  readonly loadApplier?: () => Promise<{ refreshStaleDerived(io: DesktopSaveSphereBridge): Promise<number> }>;
}

const NO_CAPABILITIES: SaveSphereCapabilities = { history: false, purge: false };

/**
 * Whether the destination exists on this desktop: the device is enrolled and the SaveSphere sync category is on (`categoryEnabled`, which the Agent only reports
 * for an enrolled device), the owner confirmed the replica and its budget, and the local copy opened. A replica that is only `blocked` (for example a revoked
 * device) or `offline` is still readable, so it stays available.
 */
export function replicaIsAvailable(status: SaveSphereLocalStatus | null): boolean {
  return status !== null && status.categoryEnabled && status.enabled && status.confirmed && status.phase !== 'unavailable';
}

/**
 * The desktop adapter (Milestone 878, PD-169): the port answered from the Agent-owned replica over `window.dude.savesphere`, so reading, searching, editing a
 * note's metadata, creating a note and trash and restore all work with no Hub. Everything that needs the Hub (history, purge and the trash summary, files,
 * collection and link authoring, tag rename and merge, marking a conflict reviewed) rejects `unavailable` with a "needs the Hub" sentence (PD-170, PD-177), and
 * `capabilities` is all false so the screens show that sentence instead of a control. `available` reads a signal fed by the replica status, so a template or computed that
 * reads it follows enabling and disabling; `ready` resolves once the first status answer is in (the route guard awaits it).
 */
export function createDesktopSaveSphere(options: DesktopSaveSphereOptions): DesktopSaveSpherePort {
  const status = signal<SaveSphereLocalStatus | null>(null);
  let subscribed = false;

  const bridge = (): DesktopSaveSphereBridge | undefined => options.bridge();
  const loadApplier = options.loadApplier ?? (() => import('./replica-doc-applier'));
  let refreshing = false;
  let refreshAgain = false;

  /**
   * After the Hub changed documents the Agent holds bytes but no passages (it has no Yjs): re-derive the stale notes in the background so search and backlinks
   * catch up even when no editor is open. One run at a time; a change that arrives meanwhile asks for one more.
   */
  async function refreshDerived(): Promise<void> {
    if (!replicaIsAvailable(status())) return;
    if (refreshing) {
      refreshAgain = true;
      return;
    }
    refreshing = true;
    try {
      do {
        refreshAgain = false;
        const b = bridge();
        if (b === undefined) return;
        try {
          await (await loadApplier()).refreshStaleDerived(b);
        } catch {
          // The chunk would not load or the replica is busy: the notes stay listed as stale and the next change tries again.
        }
      } while (refreshAgain);
    } finally {
      refreshing = false;
    }
  }

  async function run<T>(call: (b: DesktopSaveSphereBridge) => Promise<DesktopHubResult<T>>): Promise<T> {
    const b = bridge();
    if (b === undefined) throw new SaveSphereError('unavailable', 'The desktop SaveSphere copy is not available in this build.');
    let result: DesktopHubResult<T>;
    try {
      result = await call(b);
    } catch {
      throw mapReplicaError(undefined);
    }
    if (!result.ok) throw mapReplicaError(result.error);
    return result.result;
  }

  async function refreshStatus(): Promise<void> {
    const b = bridge();
    if (b === undefined) return;
    if (!subscribed) {
      subscribed = true;
      b.onStatusChanged((next) => status.set(next));
      b.onChanged((change) => {
        if (change.source === 'sync' && (change.docs.length > 0 || change.itemsTruncated || change.state)) void refreshDerived();
      });
    }
    try {
      const result = await b.status();
      if (result.ok) {
        status.set(result.result);
        void refreshDerived();
      }
    } catch {
      // No answer: the destination stays as it was (hidden until a status arrives).
    }
  }

  const ready = refreshStatus();
  const needsHub = (): Promise<never> => Promise.reject(new SaveSphereError('unavailable', NEEDS_HUB_MESSAGE, 'needs-hub'));
  const itemOrThrow = async (id: string) => {
    const item = await run((b) => b.getItem({ itemId: id }));
    if (item === null) throw new SaveSphereError('not-found', 'That item no longer exists.', 'not-found');
    return item;
  };

  return {
    kind: 'desktop',
    get available(): boolean {
      return replicaIsAvailable(status());
    },
    capabilities: NO_CAPABILITIES,
    ready,
    replicaStatus: status.asReadonly(),
    refreshStatus,

    async listItems(listOptions) {
      const { filter, offset, limit } = toLocalFilter(listOptions);
      return pageOf(await run((b) => b.listItems({ filter })), offset, limit);
    },
    async getItem(id) {
      return localToItem(await itemOrThrow(id));
    },
    async createItem(body) {
      if (body.type !== 'note' || body.file !== undefined) throw new SaveSphereError('unavailable', NEEDS_HUB_MESSAGE, 'needs-hub');
      return localToItem(await run((b) => b.createItem({
        ...(body.id === undefined ? {} : { id: body.id }), ...(body.title === undefined ? {} : { title: body.title }),
        ...(body.pinned === undefined ? {} : { pinned: body.pinned }), ...(body.archived === undefined ? {} : { archived: body.archived }),
        ...(body.tags === undefined ? {} : { tags: body.tags }), ...(body.collectionIds === undefined ? {} : { collectionIds: body.collectionIds }),
      })));
    },
    async updateItem(id, body) {
      const before = await itemOrThrow(id);
      const patch = body.patch;
      const changes = (patch.title !== undefined && patch.title !== before.title) || (patch.pinned !== undefined && patch.pinned !== before.pinned)
        || (patch.archived !== undefined && patch.archived !== before.archived) || (patch.tags !== undefined && !sameSet(patch.tags, before.tags))
        || (patch.collectionIds !== undefined && !sameSet(patch.collectionIds, before.collectionIds));
      // A local edit is written onto the replica's current row and is merged by the Hub when it syncs (a merge or conflict copy then shows in Needs review),
      // so there is no 409 to map here: the outcome is `applied`, or `unchanged` when nothing differs. `replicaState` says whether the Hub has it yet.
      if (!changes) return { status: 'unchanged', item: localToItem(before), replicaState: before.syncState };
      const after = await run((b) => b.editItem({ itemId: id, patch }));
      return { status: 'applied', item: localToItem(after), replicaState: after.syncState };
    },
    async trashItem(id) {
      return localToItem(await run((b) => b.trashItem({ itemId: id })));
    },
    async restoreItem(id) {
      return localToItem(await run((b) => b.restoreItem({ itemId: id })));
    },
    resolveReview: needsHub,
    async listNeedsReview(page) {
      const limit = Math.min(page?.limit ?? 50, 500);
      const items = await run((b) => b.listNeedsReview({ limit }));
      return { items: items.map(localToItem), nextCursor: null };
    },
    async collectionTree() {
      return { collections: buildCollectionTree(await run((b) => b.listCollections({}))) };
    },
    async listCollections(listOptions) {
      const rows = await run((b) => b.listCollections({ includeTrashed: listOptions?.includeTrashed === true }));
      return { collections: rows.map(localToCollection) };
    },
    createCollection: needsHub,
    updateCollection: needsHub,
    reorderCollections: needsHub,
    trashCollection: needsHub,
    restoreCollection: needsHub,
    async listTags() {
      return { tags: (await run((b) => b.listTags())).map(localToTag) };
    },
    renameTag: needsHub,
    mergeTags: needsHub,
    async search(q, searchOptions) {
      const page = await run((b) => b.searchItems({ q, options: toLocalSearchOptions(searchOptions) }));
      return { results: page.results.map(localToHit), nextOffset: page.nextOffset };
    },
    createLink: needsHub,
    updateLinkLabel: needsHub,
    deleteLink: needsHub,
    async listLinks(id) {
      return { links: (await run((b) => b.listLinks({ itemId: id }))).map(localToLink) };
    },
    async listBacklinks(id, query) {
      const rows = await run((b) => b.listBacklinks({ itemId: id, ...(query?.includeTrashed === undefined ? {} : { includeTrashed: query.includeTrashed }) }));
      const filtered = query?.blockId === undefined ? rows : rows.filter((row) => row.toBlockId === query.blockId);
      return { links: filtered.map(localToBacklink), nextCursor: null };
    },
    async listAttachments(id, listOptions) {
      const rows = (await run((b) => b.listAttachments({ itemId: id }))).map(localToAttachment);
      return { attachments: filterTrashed(rows, listOptions?.trashed) };
    },
    uploadFile: needsHub,
    abortUpload: needsHub,
    addAttachment: needsHub,
    trashAttachment: needsHub,
    restoreAttachment: needsHub,
    // Online only on every platform (PD-170) and a Hub step-up action (PD-177): a replica holds no history tier and never purges.
    history: needsHub,
    compareVersions: needsHub,
    restoreVersion: needsHub,
    getHistorySettings: needsHub,
    setHistorySettings: needsHub,
    trashSummary: needsHub,
    previewPurge: needsHub,
    purge: needsHub,
  };
}

const sameSet = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((value) => b.includes(value));
