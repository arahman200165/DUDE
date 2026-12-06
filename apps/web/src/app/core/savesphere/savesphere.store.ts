import { Injectable, computed, inject, signal } from '@angular/core';
import type {
  SaveSphereAttachment, SaveSphereBacklink, SaveSphereCollection, SaveSphereCollectionNode, SaveSphereItem, SaveSphereItemPatch, SaveSphereLink, SaveSphereTag,
} from '@dude/contracts/hub';
import { INITIAL_SAVE_STATUS, reduceSaveState, type SaveStatus } from '@dude/savesphere/save-state';
import { canNestUnder, findNode, reorderedIds, trashedRoots, validateCollectionName } from './savesphere-collections';
import { mapSaveSphereError } from './savesphere-errors';
import {
  DEFAULT_SAVESPHERE_FILTERS, clearedFilters, filtersEqual, toListOptions, type SaveSphereFilters,
} from './savesphere-filters';
import { saveStateView } from './savesphere-save-view';
import { checkTagRename, mergeOutcome } from './savesphere-tags';
import {
  appendPage, applyPatch, describeUpdateStatus, flattenCollections, isEditableLink, itemMatchesView, mergePatches, metaOf, normalizeLinkLabel, patchIsEmpty, removeItem, replaceItem,
  toPickerCandidates, unknownLinkTargets, type CollectionOption, type PickerCandidate,
} from './savesphere-view-model';
import { SaveSphereError } from './savesphere.port';
import { SAVESPHERE } from './savesphere.token';

export type LoadStatus = 'idle' | 'loading' | 'loaded' | 'error';

/** One async section of the detail (links, backlinks, attachments): a failure in one never blanks the others. */
export interface Section<T> {
  readonly status: LoadStatus;
  readonly data: readonly T[];
  readonly error: SaveSphereError | null;
}

const emptySection = <T>(): Section<T> => ({ status: 'idle', data: [], error: null });

export interface Notice {
  readonly kind: 'info' | 'error';
  readonly text: string;
}

/**
 * SaveSphere client state (32-SS2, Milestone 870): the list with its filters and keyset paging, the Needs review list (PD-160), the selected item with its
 * links, backlinks and attachments, and the PD-164 save state of metadata edits (web mode: there is no local durable write, so an edit goes straight to
 * `pending upload`). Every call goes through the `SAVESPHERE` port; nothing here knows a host. Nothing loads until a screen asks (`ensureListLoaded`,
 * `openItem`), so an absent destination costs nothing. Stale responses (a filter changed, another item opened) are dropped by a request counter.
 */
@Injectable({ providedIn: 'root' })
export class SaveSphereStore {
  private readonly port = inject(SAVESPHERE);

  readonly available = this.port.available;

  // ---- List ----------------------------------------------------------------------------------------------------------------------------------------
  private readonly filtersState = signal<SaveSphereFilters>(DEFAULT_SAVESPHERE_FILTERS);
  private readonly itemsState = signal<readonly SaveSphereItem[]>([]);
  private readonly nextCursorState = signal<string | null>(null);
  private readonly listStatusState = signal<LoadStatus>('idle');
  private readonly listErrorState = signal<SaveSphereError | null>(null);
  private readonly loadingMoreState = signal(false);
  private readonly loadMoreErrorState = signal<SaveSphereError | null>(null);
  private listRequest = 0;

  readonly filters = this.filtersState.asReadonly();
  readonly items = this.itemsState.asReadonly();
  readonly listStatus = this.listStatusState.asReadonly();
  readonly listError = this.listErrorState.asReadonly();
  readonly loadingMore = this.loadingMoreState.asReadonly();
  readonly loadMoreError = this.loadMoreErrorState.asReadonly();
  readonly canLoadMore = computed(() => this.nextCursorState() !== null && !this.loadingMoreState() && this.listStatusState() === 'loaded');
  readonly isDefaultFilters = computed(() => filtersEqual(this.filtersState(), DEFAULT_SAVESPHERE_FILTERS));

  // ---- Needs review (PD-160) -----------------------------------------------------------------------------------------------------------------------
  private readonly reviewState = signal<Section<SaveSphereItem>>(emptySection());
  private readonly reviewCursor = signal<string | null>(null);
  readonly needsReview = this.reviewState.asReadonly();
  readonly canLoadMoreReview = computed(() => this.reviewCursor() !== null);

  // ---- Facets (collections and tags, for the filter bar and the detail pickers) --------------------------------------------------------------------------
  private readonly collectionsState = signal<readonly CollectionOption[]>([]);
  private readonly collectionTreeState = signal<readonly SaveSphereCollectionNode[]>([]);
  private readonly trashedCollectionsState = signal<Section<SaveSphereCollection>>(emptySection());
  private readonly tagsState = signal<readonly SaveSphereTag[]>([]);
  private readonly facetsStatusState = signal<LoadStatus>('idle');
  readonly collections = this.collectionsState.asReadonly();
  /** The live notebook and collection tree (children in the Hub's order). */
  readonly collectionTree = this.collectionTreeState.asReadonly();
  /** The roots of trashed subtrees, loaded on demand (`loadTrashedCollections`). */
  readonly trashedCollections = this.trashedCollectionsState.asReadonly();
  readonly tags = this.tagsState.asReadonly();
  readonly facetsStatus = this.facetsStatusState.asReadonly();

  // ---- Row actions and notices -----------------------------------------------------------------------------------------------------------------------
  private readonly busyState = signal<ReadonlySet<string>>(new Set());
  private readonly noticeState = signal<Notice | null>(null);
  readonly busyIds = this.busyState.asReadonly();
  /** The latest outcome in words, for a polite live region. Cleared by `dismissNotice` or the next action. */
  readonly notice = this.noticeState.asReadonly();

  // ---- Detail ----------------------------------------------------------------------------------------------------------------------------------------
  /** The last item the Hub confirmed (its `revision` is what an edit is based on); `detailItem` adds edits still on their way. */
  private confirmed: SaveSphereItem | null = null;
  private readonly detailItemState = signal<SaveSphereItem | null>(null);
  private readonly detailStatusState = signal<LoadStatus>('idle');
  private readonly detailErrorState = signal<SaveSphereError | null>(null);
  private readonly linksState = signal<Section<SaveSphereLink>>(emptySection());
  private readonly backlinksState = signal<Section<SaveSphereBacklink>>(emptySection());
  private readonly attachmentsState = signal<Section<SaveSphereAttachment>>(emptySection());
  private readonly linkTitlesState = signal<ReadonlyMap<string, string>>(new Map());
  private readonly saveStatusState = signal<SaveStatus>(INITIAL_SAVE_STATUS);
  private readonly saveErrorState = signal<SaveSphereError | null>(null);
  private detailRequest = 0;
  private pendingPatch: SaveSphereItemPatch | null = null;
  private pendingCovers = 0;
  private flushing = false;

  readonly detailItem = this.detailItemState.asReadonly();
  readonly detailStatus = this.detailStatusState.asReadonly();
  readonly detailError = this.detailErrorState.asReadonly();
  readonly links = this.linksState.asReadonly();
  readonly backlinks = this.backlinksState.asReadonly();
  readonly attachments = this.attachmentsState.asReadonly();
  readonly linkTitles = this.linkTitlesState.asReadonly();
  readonly saveStatus = this.saveStatusState.asReadonly();
  readonly saveError = this.saveErrorState.asReadonly();
  readonly saveView = computed(() => saveStateView(this.saveStatusState()));
  /** A trashed item is read-only until it is restored (an edit to it would only raise the edited-after-deletion flag). */
  readonly detailEditable = computed(() => {
    const item = this.detailItemState();
    return item !== null && item.trashedAt === null;
  });

  // ---- List operations -------------------------------------------------------------------------------------------------------------------------------

  /** First visit: load the list, Needs review and the facets. Later visits keep what is shown (the Refresh button reloads). */
  ensureListLoaded(): void {
    if (this.listStatusState() !== 'idle') return;
    this.refresh();
  }

  refresh(): void {
    void this.loadList();
    void this.loadNeedsReview();
    void this.loadFacets();
  }

  setFilters(patch: Partial<SaveSphereFilters>): void {
    const next = { ...this.filtersState(), ...patch };
    if (filtersEqual(next, this.filtersState())) return;
    this.filtersState.set(next);
    void this.loadList();
  }

  clearFilters(): void {
    this.setFilters(clearedFilters(this.filtersState()));
  }

  async loadList(): Promise<void> {
    const request = ++this.listRequest;
    this.listStatusState.set('loading');
    this.listErrorState.set(null);
    this.loadMoreErrorState.set(null);
    try {
      const page = await this.port.listItems(toListOptions(this.filtersState()));
      if (request !== this.listRequest) return;
      this.itemsState.set(page.items);
      this.nextCursorState.set(page.nextCursor);
      this.listStatusState.set('loaded');
    } catch (error) {
      if (request !== this.listRequest) return;
      this.itemsState.set([]);
      this.nextCursorState.set(null);
      this.listErrorState.set(mapSaveSphereError(error));
      this.listStatusState.set('error');
    }
  }

  async loadMore(): Promise<void> {
    const cursor = this.nextCursorState();
    if (cursor === null || this.loadingMoreState()) return;
    const request = this.listRequest;
    this.loadingMoreState.set(true);
    this.loadMoreErrorState.set(null);
    try {
      const page = await this.port.listItems(toListOptions(this.filtersState(), cursor));
      if (request !== this.listRequest) return;
      this.itemsState.update((items) => appendPage(items, page.items));
      this.nextCursorState.set(page.nextCursor);
    } catch (error) {
      if (request === this.listRequest) this.loadMoreErrorState.set(mapSaveSphereError(error));
    } finally {
      this.loadingMoreState.set(false);
    }
  }

  async loadNeedsReview(): Promise<void> {
    this.reviewState.update((s) => ({ ...s, status: 'loading', error: null }));
    try {
      const page = await this.port.listNeedsReview({ limit: 50 });
      this.reviewState.set({ status: 'loaded', data: page.items, error: null });
      this.reviewCursor.set(page.nextCursor);
    } catch (error) {
      this.reviewState.set({ status: 'error', data: [], error: mapSaveSphereError(error) });
      this.reviewCursor.set(null);
    }
  }

  async loadMoreNeedsReview(): Promise<void> {
    const cursor = this.reviewCursor();
    if (cursor === null) return;
    try {
      const page = await this.port.listNeedsReview({ limit: 50, cursor });
      this.reviewState.update((s) => ({ ...s, data: appendPage(s.data, page.items) }));
      this.reviewCursor.set(page.nextCursor);
    } catch (error) {
      this.noticeState.set({ kind: 'error', text: mapSaveSphereError(error).message });
    }
  }

  async loadFacets(): Promise<void> {
    this.facetsStatusState.set('loading');
    const [tree, tags] = await Promise.allSettled([this.port.collectionTree(), this.port.listTags()]);
    if (tree.status === 'fulfilled') this.applyTree(tree.value.collections);
    if (tags.status === 'fulfilled') this.tagsState.set(tags.value.tags);
    // Filters and pickers degrade to "none yet" when this fails; the list itself reports its own error.
    this.facetsStatusState.set(tree.status === 'rejected' && tags.status === 'rejected' ? 'error' : 'loaded');
  }

  /** Creates a note (empty unless a title is given) and returns it (the caller navigates to it or links it), or null with a notice when the Hub refused. */
  async createNote(title = ''): Promise<SaveSphereItem | null> {
    this.noticeState.set(null);
    try {
      const item = await this.port.createItem({ type: 'note', title: title.slice(0, 300) });
      this.syncIntoList(item);
      return item;
    } catch (error) {
      this.noticeState.set({ kind: 'error', text: mapSaveSphereError(error).message });
      return null;
    }
  }

  setPinned(item: SaveSphereItem, pinned: boolean): Promise<void> {
    return this.rowAction(item.id, async () => {
      const result = await this.port.updateItem(item.id, { basedOnRevision: item.revision, patch: { pinned }, base: metaOf(item) });
      this.afterRowEdit(result.item, result.status, pinned ? 'Pinned' : 'Unpinned');
    });
  }

  setArchived(item: SaveSphereItem, archived: boolean): Promise<void> {
    return this.rowAction(item.id, async () => {
      const result = await this.port.updateItem(item.id, { basedOnRevision: item.revision, patch: { archived }, base: metaOf(item) });
      this.afterRowEdit(result.item, result.status, archived ? 'Archived' : 'Unarchived');
    });
  }

  trash(item: SaveSphereItem): Promise<void> {
    return this.rowAction(item.id, async () => {
      const trashed = await this.port.trashItem(item.id);
      this.syncIntoList(trashed);
      this.noticeState.set({ kind: 'info', text: 'Moved to the trash. It can be restored for 30 days.' });
    });
  }

  restore(item: SaveSphereItem): Promise<void> {
    return this.rowAction(item.id, async () => {
      const restored = await this.port.restoreItem(item.id);
      this.syncIntoList(restored);
      this.noticeState.set({ kind: 'info', text: 'Restored.' });
    });
  }

  /** Marks an item reviewed (clears `needs_review`): it leaves the Needs review list and keeps living in the library. */
  resolveReview(item: SaveSphereItem): Promise<void> {
    return this.rowAction(item.id, async () => {
      const resolved = await this.port.resolveReview(item.id);
      this.reviewState.update((s) => ({ ...s, data: removeItem(s.data, item.id) }));
      this.syncIntoList(resolved);
      this.adoptConfirmed(resolved);
      this.noticeState.set({ kind: 'info', text: 'Marked as reviewed.' });
    });
  }

  dismissNotice(): void {
    this.noticeState.set(null);
  }

  // ---- Collections (Milestone 872) -------------------------------------------------------------------------------------------------------------------
  // Every collection, tag and link action below answers `null` on success or a fixed sentence for the screen to show beside the control that asked
  // (a refused move, a name that is taken); a success is also said once in the polite live region.

  /** Creates a notebook (`parentId` null) or a collection under `parentId`. */
  createCollection(rawName: string, parentId: string | null): Promise<string | null> {
    const check = validateCollectionName(rawName);
    if (!check.ok) return Promise.resolve(check.message);
    if (parentId !== null && !canNestUnder(this.collectionTreeState(), parentId)) return Promise.resolve('Collections can be nested at most 8 levels deep.');
    return this.panelAction('collection:new', async () => {
      const created = await this.port.createCollection({ name: check.name, parentId });
      await this.reloadCollections();
      this.noticeState.set({ kind: 'info', text: `Created the ${created.kind} "${created.name}".` });
    });
  }

  renameCollection(id: string, rawName: string): Promise<string | null> {
    const check = validateCollectionName(rawName);
    if (!check.ok) return Promise.resolve(check.message);
    return this.panelAction(`collection:${id}`, async () => {
      await this.port.updateCollection(id, { name: check.name });
      await this.reloadCollections();
      this.noticeState.set({ kind: 'info', text: `Renamed to "${check.name}".` });
    });
  }

  /** Moves a collection under `parentId` (null: to the top level, where it becomes a notebook). A cycle or a move past the depth limit comes back as a sentence. */
  moveCollection(id: string, parentId: string | null): Promise<string | null> {
    return this.panelAction(`collection:${id}`, async () => {
      await this.port.updateCollection(id, { parentId });
      await this.reloadCollections();
      this.noticeState.set({ kind: 'info', text: parentId === null ? 'Moved to the top level.' : 'Moved.' });
    });
  }

  /** Moves a collection one place among its siblings (the tree's order is the Hub's `sort`). */
  reorderCollection(id: string, direction: 'up' | 'down'): Promise<string | null> {
    const tree = this.collectionTreeState();
    const parentId = parentIdOf(tree, id);
    const siblings = (parentId === null ? tree : findNode(tree, parentId)?.children ?? []).filter((node) => node.trashedAt === null);
    const order = reorderedIds(siblings, id, direction);
    if (order === null) return Promise.resolve(null);
    return this.panelAction(`collection:${id}`, async () => {
      await this.port.reorderCollections({ parentId, orderedIds: [...order] });
      await this.reloadCollections();
      this.noticeState.set({ kind: 'info', text: direction === 'up' ? 'Moved up.' : 'Moved down.' });
    });
  }

  /** Trashes the collection with everything inside it (the screen has shown the preview). A filter on it or on anything inside it is dropped. */
  trashCollection(id: string): Promise<string | null> {
    return this.panelAction(`collection:${id}`, async () => {
      const trashed = await this.port.trashCollection(id);
      await this.reloadCollections();
      if (this.trashedCollectionsState().status !== 'idle') void this.loadTrashedCollections();
      const selected = this.filtersState().collectionId;
      if (selected !== null && !this.collectionsState().some((option) => option.id === selected)) this.setFilters({ collectionId: null });
      this.noticeState.set({ kind: 'info', text: `Moved "${trashed.name}" to the trash. Restore it from Trashed collections.` });
    });
  }

  restoreCollection(id: string): Promise<string | null> {
    return this.panelAction(`collection:${id}`, async () => {
      const restored = await this.port.restoreCollection(id);
      await Promise.all([this.reloadCollections(), this.loadTrashedCollections()]);
      this.noticeState.set({ kind: 'info', text: `Restored "${restored.name}".` });
    });
  }

  /** The Hub has no trashed-only route: `includeTrashed` lists both, and the roots of the trashed subtrees are picked out here. */
  async loadTrashedCollections(): Promise<void> {
    this.trashedCollectionsState.update((section) => ({ ...section, status: 'loading', error: null }));
    try {
      const all = await this.port.listCollections({ includeTrashed: true });
      this.trashedCollectionsState.set({ status: 'loaded', data: trashedRoots(all.collections), error: null });
    } catch (error) {
      this.trashedCollectionsState.set({ status: 'error', data: [], error: mapSaveSphereError(error) });
    }
  }

  /** Selects a collection to filter the list by (null clears it); a selected one keeps showing in the tree. */
  selectCollection(id: string | null): void {
    this.setFilters({ collectionId: id });
  }

  setIncludeDescendants(include: boolean): void {
    this.setFilters({ includeDescendants: include });
  }

  private async reloadCollections(): Promise<void> {
    const tree = await this.port.collectionTree();
    this.applyTree(tree.collections);
    // Items' own collection lists and the filtered list may have changed with a move or a trash.
    if (this.filtersState().collectionId !== null) void this.loadList();
  }

  private applyTree(tree: readonly SaveSphereCollectionNode[]): void {
    this.collectionTreeState.set(tree);
    this.collectionsState.set(flattenCollections(tree));
  }

  // ---- Tags (Milestone 872) --------------------------------------------------------------------------------------------------------------------------

  renameTag(tag: SaveSphereTag, rawName: string): Promise<string | null> {
    const check = checkTagRename(this.tagsState(), tag, rawName);
    if (!check.ok) return Promise.resolve(check.message);
    return this.panelAction(`tag:${tag.id}`, async () => {
      const renamed = await this.port.renameTag(tag.id, check.name);
      await this.reloadTags();
      if (this.filtersState().tag === tag.name) this.setFilters({ tag: renamed.name });
      else void this.loadList();
      this.noticeState.set({ kind: 'info', text: `Renamed #${tag.name} to #${renamed.name}.` });
    });
  }

  /** Moves every item of `source` to `target` and removes `source` (the screen has shown "moves N items" and the owner confirmed). */
  mergeTags(source: SaveSphereTag, target: SaveSphereTag): Promise<string | null> {
    if (source.id === target.id) return Promise.resolve('Pick a different tag to merge into.');
    return this.panelAction(`tag:${source.id}`, async () => {
      const merged = await this.port.mergeTags(source.id, target.id);
      await this.reloadTags();
      if (this.filtersState().tag === source.name) this.setFilters({ tag: target.name });
      else void this.loadList();
      this.noticeState.set({ kind: 'info', text: mergeOutcome(source, target, merged.moved) });
    });
  }

  selectTag(name: string | null): void {
    this.setFilters({ tag: name });
  }

  private async reloadTags(): Promise<void> {
    this.tagsState.set((await this.port.listTags()).tags);
  }

  // ---- Item picker (links, wikilinks) ----------------------------------------------------------------------------------------------------------------

  /**
   * Items for a title typeahead: the most recently updated ones for an empty query, else the Hub's search (a title hit counts double, so titles rank first).
   * The open item is left out. Rejects with a `SaveSphereError` (the picker shows it as "could not search", never as "no results").
   */
  async findItems(query: string, excludeId?: string): Promise<readonly PickerCandidate[]> {
    const text = query.trim().slice(0, 256);
    const items = text === ''
      ? (await this.port.listItems({ limit: 9, sort: 'updated', direction: 'desc' })).items
      : (await this.port.search(text, { limit: 9 })).results.map((hit) => hit.item);
    return toPickerCandidates(items, excludeId).slice(0, 8);
  }

  // ---- Detail operations -----------------------------------------------------------------------------------------------------------------------------

  /** Opens an item: the record first (a not-found or unreachable Hub is reported for the whole page), then links, backlinks and attachments independently. */
  async openItem(id: string): Promise<void> {
    const request = ++this.detailRequest;
    this.resetDetail();
    this.detailStatusState.set('loading');
    try {
      const item = await this.port.getItem(id);
      if (request !== this.detailRequest) return;
      this.confirmed = item;
      this.detailItemState.set(item);
      this.detailStatusState.set('loaded');
    } catch (error) {
      if (request !== this.detailRequest) return;
      this.detailErrorState.set(mapSaveSphereError(error));
      this.detailStatusState.set('error');
      return;
    }
    void this.loadRelations(id, request);
  }

  closeItem(): void {
    this.detailRequest++;
    this.resetDetail();
  }

  /**
   * A metadata edit (title, pin, archive, tags, collections). It shows at once, the save state goes to `pending upload` (web mode, PD-164), and edits queue:
   * one request is in flight at a time, each at the revision the Hub last confirmed, and edits made meanwhile are coalesced into the next request. A failure
   * keeps the queued edit and the state `failed` until `retrySave` or `discardUnsaved`.
   */
  editMetadata(patch: SaveSphereItemPatch): void {
    if (patchIsEmpty(patch) || this.confirmed === null || !this.detailEditable()) return;
    this.pendingPatch = mergePatches(this.pendingPatch, patch);
    this.pendingCovers++;
    this.detailItemState.update((item) => (item === null ? item : applyPatch(item, patch)));
    this.saveStatusState.update((s) => reduceSaveState(s, { type: 'edit-committed' }, 'web'));
    void this.flush();
  }

  retrySave(): void {
    if (this.saveStatusState().state !== 'failed') return;
    this.saveErrorState.set(null);
    this.saveStatusState.update((s) => reduceSaveState(s, { type: 'retry' }, 'web'));
    void this.flush();
  }

  /** Drops the edits the Hub did not take and reloads the item from it. */
  async discardUnsaved(): Promise<void> {
    const id = this.confirmed?.id;
    this.pendingPatch = null;
    this.pendingCovers = 0;
    this.saveErrorState.set(null);
    this.saveStatusState.set(INITIAL_SAVE_STATUS);
    if (id !== undefined) await this.openItem(id);
  }

  /** Trash or restore the open item. Edits still unsaved are not carried across (the Hub applies trash to the stored item). */
  async trashOpen(): Promise<void> {
    const item = this.confirmed;
    if (item === null) return;
    if (this.pendingPatch !== null || this.flushing) {
      this.noticeState.set({ kind: 'error', text: 'Wait for the save to finish before moving this to the trash.' });
      return;
    }
    await this.rowAction(item.id, async () => {
      const trashed = await this.port.trashItem(item.id);
      this.adoptConfirmed(trashed);
      this.syncIntoList(trashed);
      this.noticeState.set({ kind: 'info', text: 'Moved to the trash. It can be restored for 30 days.' });
    });
  }

  async restoreOpen(): Promise<void> {
    const item = this.confirmed;
    if (item === null) return;
    await this.rowAction(item.id, async () => {
      const restored = await this.port.restoreItem(item.id);
      this.adoptConfirmed(restored);
      this.syncIntoList(restored);
      this.noticeState.set({ kind: 'info', text: 'Restored.' });
    });
  }

  // ---- Links (Milestone 872) -------------------------------------------------------------------------------------------------------------------------

  /** Authors a `related` or `source` link from the open item to `target` (idempotent on the Hub: the same pair and kind answers the existing link). */
  addLink(target: PickerCandidate, kind: 'related' | 'source', rawLabel: string): Promise<string | null> {
    const from = this.confirmed;
    if (from === null || !this.detailEditable()) return Promise.resolve('Restore this item to change its links.');
    if (target.id === from.id) return Promise.resolve('An item cannot link to itself.');
    const label = normalizeLinkLabel(rawLabel);
    if (label === undefined) return Promise.resolve('A link label is at most 200 characters.');
    return this.panelAction(`link:new`, async () => {
      const link = await this.port.createLink({ fromItemId: from.id, toItemId: target.id, kind, ...(label === null ? {} : { label }) });
      if (this.confirmed?.id !== from.id) return;
      this.linksState.update((section) => ({ ...section, status: 'loaded', data: [...section.data.filter((existing) => existing.id !== link.id), link] }));
      this.linkTitlesState.update((titles) => new Map(titles).set(target.id, target.title));
      this.noticeState.set({ kind: 'info', text: `Linked to "${target.title}".` });
    });
  }

  relabelLink(link: SaveSphereLink, rawLabel: string): Promise<string | null> {
    if (!isEditableLink(link)) return Promise.resolve('Only links you made by hand can be changed here.');
    const label = normalizeLinkLabel(rawLabel);
    if (label === undefined) return Promise.resolve('A link label is at most 200 characters.');
    return this.panelAction(`link:${link.id}`, async () => {
      const updated = await this.port.updateLinkLabel(link.id, label);
      this.linksState.update((section) => ({ ...section, data: section.data.map((existing) => (existing.id === updated.id ? updated : existing)) }));
      this.noticeState.set({ kind: 'info', text: label === null ? 'Link label removed.' : 'Link label saved.' });
    });
  }

  removeLink(link: SaveSphereLink): Promise<string | null> {
    if (!isEditableLink(link)) return Promise.resolve('Only links you made by hand can be removed here.');
    return this.panelAction(`link:${link.id}`, async () => {
      await this.port.deleteLink(link.id);
      this.linksState.update((section) => ({ ...section, data: section.data.filter((existing) => existing.id !== link.id) }));
      this.noticeState.set({ kind: 'info', text: 'Link removed.' });
    });
  }

  // ---- Internals -----------------------------------------------------------------------------------------------------------------------------------------

  private async flush(): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    try {
      while (this.pendingPatch !== null && this.saveStatusState().state !== 'failed') {
        const base = this.confirmed;
        if (base === null) break;
        const patch = this.pendingPatch;
        const covers = this.pendingCovers;
        this.pendingPatch = null;
        this.pendingCovers = 0;
        this.saveStatusState.update((s) => reduceSaveState(s, { type: 'upload-started' }, 'web'));
        try {
          const result = await this.port.updateItem(base.id, { basedOnRevision: base.revision, patch, base: metaOf(base) });
          this.syncIntoList(result.item);
          if (this.confirmed?.id !== base.id) return; // another item was opened meanwhile; its state is not ours to touch
          this.confirmed = result.item;
          this.detailItemState.set(applyPatch(result.item, this.pendingPatch));
          this.saveStatusState.update((s) => reduceSaveState(s, { type: 'upload-acked', covered: covers }, 'web'));
          const words = describeUpdateStatus(result);
          if (words !== null) this.noticeState.set({ kind: 'info', text: words });
          if (result.status === 'conflict-copied') void this.loadNeedsReview();
        } catch (error) {
          if (this.confirmed?.id !== base.id) return;
          this.pendingPatch = mergePatches(patch, this.pendingPatch ?? {});
          this.pendingCovers += covers;
          this.saveErrorState.set(mapSaveSphereError(error));
          this.saveStatusState.update((s) => reduceSaveState(s, { type: 'upload-failed' }, 'web'));
        }
      }
    } finally {
      this.flushing = false;
    }
  }

  private resetDetail(): void {
    this.confirmed = null;
    this.pendingPatch = null;
    this.pendingCovers = 0;
    this.detailItemState.set(null);
    this.detailStatusState.set('idle');
    this.detailErrorState.set(null);
    this.linksState.set(emptySection());
    this.backlinksState.set(emptySection());
    this.attachmentsState.set(emptySection());
    this.saveStatusState.set(INITIAL_SAVE_STATUS);
    this.saveErrorState.set(null);
  }

  private async loadRelations(id: string, request: number): Promise<void> {
    const load = async <T>(call: () => Promise<readonly T[]>, set: (section: Section<T>) => void): Promise<void> => {
      set({ status: 'loading', data: [], error: null });
      try {
        const data = await call();
        if (request === this.detailRequest) set({ status: 'loaded', data, error: null });
      } catch (error) {
        if (request === this.detailRequest) set({ status: 'error', data: [], error: mapSaveSphereError(error) });
      }
    };
    await Promise.all([
      load(async () => (await this.port.listLinks(id)).links, (s) => this.linksState.set(s)),
      load(async () => (await this.port.listBacklinks(id, { limit: 50 })).links, (s) => this.backlinksState.set(s)),
      load(async () => (await this.port.listAttachments(id, { trashed: 'any' })).attachments, (s) => this.attachmentsState.set(s)),
    ]);
    if (request === this.detailRequest) await this.resolveLinkTitles(this.linksState().data, request);
  }

  /** Best effort: the titles of the items an outgoing link points at (a link row has only ids). A failure leaves the generic label. */
  private async resolveLinkTitles(links: readonly SaveSphereLink[], request: number): Promise<void> {
    const ids = unknownLinkTargets(links, this.linkTitlesState());
    if (ids.length === 0) return;
    const results = await Promise.allSettled(ids.map((id) => this.port.getItem(id)));
    if (request !== this.detailRequest) return;
    const next = new Map(this.linkTitlesState());
    for (const result of results) if (result.status === 'fulfilled') next.set(result.value.id, result.value.title);
    this.linkTitlesState.set(next);
  }

  private adoptConfirmed(item: SaveSphereItem): void {
    if (this.confirmed?.id !== item.id) return;
    this.confirmed = item;
    this.detailItemState.set(applyPatch(item, this.pendingPatch));
  }

  /** Keeps the shown list right after an edit: updated in place while it still belongs to the view, dropped when it no longer does. */
  private syncIntoList(item: SaveSphereItem): void {
    const view = this.filtersState().view;
    this.itemsState.update((items) => (itemMatchesView(item, view) ? replaceItem(items, item) : removeItem(items, item.id)));
    this.reviewState.update((s) => (item.needsReview ? { ...s, data: replaceItem(s.data, item) } : { ...s, data: removeItem(s.data, item.id) }));
  }

  private afterRowEdit(item: SaveSphereItem, status: string, words: string): void {
    this.syncIntoList(item);
    this.adoptConfirmed(item);
    this.noticeState.set({ kind: 'info', text: status === 'unchanged' ? 'Nothing changed.' : words });
  }

  /** Runs a panel action under a busy key and answers `null` or the fixed sentence of the failure (the caller shows it next to the control). */
  private async panelAction(key: string, action: () => Promise<void>): Promise<string | null> {
    if (this.busyState().has(key)) return null;
    this.noticeState.set(null);
    this.busyState.update((s) => new Set(s).add(key));
    try {
      await action();
      return null;
    } catch (error) {
      return mapSaveSphereError(error).message;
    } finally {
      this.busyState.update((s) => {
        const next = new Set(s);
        next.delete(key);
        return next;
      });
    }
  }

  private async rowAction(id: string, action: () => Promise<void>): Promise<void> {
    if (this.busyState().has(id)) return;
    this.noticeState.set(null);
    this.busyState.update((s) => new Set(s).add(id));
    try {
      await action();
    } catch (error) {
      this.noticeState.set({ kind: 'error', text: mapSaveSphereError(error).message });
    } finally {
      this.busyState.update((s) => {
        const next = new Set(s);
        next.delete(id);
        return next;
      });
    }
  }
}

/** The parent of a collection in the tree: its parent's id, null for a root (or when it is not in the tree). */
function parentIdOf(tree: readonly SaveSphereCollectionNode[], id: string): string | null {
  return findNode(tree, id)?.parentId ?? null;
}
