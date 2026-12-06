import type {
  SaveSphereAttachment,
  SaveSphereAttachmentCreateRequest,
  SaveSphereAttachmentsResponse,
  SaveSphereBacklinksResponse,
  SaveSphereCollection,
  SaveSphereCollectionCreateRequest,
  SaveSphereCollectionReorderRequest,
  SaveSphereCollectionTreeResponse,
  SaveSphereCollectionUpdateRequest,
  SaveSphereCollectionsResponse,
  SaveSphereHistoryCompareResponse,
  SaveSphereHistoryResponse,
  SaveSphereHistoryRestoreResponse,
  SaveSphereHistorySettings,
  SaveSphereHistorySettingsRequest,
  SaveSphereItem,
  SaveSphereItemCreateRequest,
  SaveSphereItemListOptions,
  SaveSphereItemPage,
  SaveSphereItemUpdateRequest,
  SaveSphereItemUpdateResult,
  SaveSphereLink,
  SaveSphereLinkCreateRequest,
  SaveSphereLinksResponse,
  SaveSphereSearchOptions,
  SaveSphereSearchResponse,
  SaveSpherePurgePreview,
  SaveSpherePurgeResponse,
  SaveSphereTag,
  SaveSphereTagMergeResponse,
  SaveSphereTagsResponse,
  SaveSphereTrashSummary,
} from '@dude/contracts/hub';

/** Which adapter answers: the Hub-served web build, a desktop (its replica over IPC, Milestone 878), or nothing (Pages, standalone web). */
export type SaveSphereHostKind = 'hub-web' | 'desktop' | 'unavailable';

/**
 * What went wrong, in terms a screen can act on (not HTTP): `unavailable` this host has no SaveSphere, `unreachable` the Hub did not answer
 * (network, 5xx, 429, a chunk that would not load), `unauthorized` the owner session is gone, `transferred` the Hub was moved away and is read-only
 * for good, `not-found` the item or collection no longer exists, `conflict` a 409 (a stale or conflicting change), `too-large` a 413, `incompatible`
 * this page and the Hub are out of date with each other, `rejected` any other refusal (400, 403).
 */
export type SaveSphereErrorKind = 'unavailable' | 'unreachable' | 'unauthorized' | 'transferred' | 'not-found' | 'conflict' | 'too-large' | 'incompatible' | 'rejected';

export class SaveSphereError extends Error {
  /** `reason` is the Hub's closed SaveSphere reason (`stale-revision`, `tag-exists`, `update-too-large`, ...) when it sent one. */
  constructor(readonly kind: SaveSphereErrorKind, message: string, readonly reason?: string, readonly status?: number) {
    super(message);
    this.name = 'SaveSphereError';
  }
}

/**
 * What a port can do beyond reading and editing notes. Each flag gates a whole panel, so a host that cannot do it shows an honest "needs the Hub" line
 * instead of a control that always fails. Hub web has both; the desktop replica has neither (PD-170: history is online-only on every platform; PD-177: a purge
 * is a Hub step-up action), and `unavailable` has none.
 */
export interface SaveSphereCapabilities {
  /** Version history, compare and restore (Milestone 873). */
  readonly history: boolean;
  /** The trash summary and the previewed, confirmed permanent purge (Milestone 874). */
  readonly purge: boolean;
}

/** An edit's outcome as the contract states it, plus, from a replica, whether that edit has reached the Hub yet (the PD-164 chip reads it). */
export interface SaveSphereUpdateOutcome extends SaveSphereItemUpdateResult {
  /** Set by the desktop replica only: `pending` is a local edit the Hub has not confirmed, `failed` one it refused, `synced` one it holds. */
  readonly replicaState?: 'synced' | 'pending' | 'failed';
}

/** What an upload reports while it runs and what it asks of the port (a pure transport concern: the store owns the state machine). */
export interface SaveSphereUploadOptions {
  /** Resume this session (the id a failed attempt reported through `onSession`) instead of starting a new one. */
  readonly uploadId?: string;
  readonly signal?: AbortSignal;
  /** Called once the Hub's session id is known, so a failed upload can be resumed. */
  readonly onSession?: (uploadId: string) => void;
  readonly onProgress?: (progress: { readonly receivedBytes: number; readonly totalBytes: number }) => void;
}

/** A completed upload: `uploadId` is what `addAttachment` and a File item's `file` adopt. */
export interface SaveSphereUploaded {
  readonly uploadId: string;
  readonly sha256: string;
  readonly size: number;
}

/**
 * The SaveSphere data port (32-SS2, Milestone 870): everything the destination reads and writes, typed over the `@dude/api-client` `saveSphere*` methods with
 * the credential taken out (the adapter owns it: the owner cookie plus CSRF on Hub web). `available` is synchronous so a route `canMatch`, the sidebar and the
 * palette can decide without a round trip: when it is false the destination does not exist (no link, no route, no palette entry) and every method rejects with
 * a `SaveSphereError` of kind `unavailable`. Every method rejects with a `SaveSphereError`, never a raw client error.
 */
export interface SaveSpherePort {
  readonly kind: SaveSphereHostKind;
  /**
   * Synchronous so a route `canMatch`, the sidebar and the palette decide without a round trip. Hub web: always true. Desktop: true once this device is
   * enrolled, the SaveSphere sync category is on and the replica's first-sync budget was confirmed (read it inside a template or a computed and it follows).
   */
  readonly available: boolean;
  readonly capabilities: SaveSphereCapabilities;
  /** Resolves once `available` reflects the host (the desktop reads its replica status asynchronously); absent when it never changes. A route guard awaits it. */
  readonly ready?: Promise<void>;
  listItems(options?: SaveSphereItemListOptions): Promise<SaveSphereItemPage>;
  getItem(id: string): Promise<SaveSphereItem>;
  createItem(body: SaveSphereItemCreateRequest): Promise<SaveSphereItem>;
  /** Always answers with the merge outcome (`applied`, `merged`, `unchanged`, or `conflict-copied` for a past-the-limit union). */
  updateItem(id: string, body: SaveSphereItemUpdateRequest): Promise<SaveSphereUpdateOutcome>;
  trashItem(id: string): Promise<SaveSphereItem>;
  restoreItem(id: string): Promise<SaveSphereItem>;
  /** Clears `needs_review` (a conflict copy or an item edited after it was deleted elsewhere). */
  resolveReview(id: string): Promise<SaveSphereItem>;
  listNeedsReview(page?: { limit?: number; cursor?: string }): Promise<SaveSphereItemPage>;
  collectionTree(): Promise<SaveSphereCollectionTreeResponse>;
  /** Every collection, flat; with `includeTrashed` the trashed ones too (the Hub has no trashed-only route, so a screen filters on `trashedAt`). */
  listCollections(options?: { includeTrashed?: boolean }): Promise<SaveSphereCollectionsResponse>;
  createCollection(body: SaveSphereCollectionCreateRequest): Promise<SaveSphereCollection>;
  /** Rename and or move (`parentId: null` moves to the root). A cycle or a move past the depth limit is refused with reason `cycle` or `depth-exceeded`. */
  updateCollection(id: string, body: SaveSphereCollectionUpdateRequest): Promise<SaveSphereCollection>;
  reorderCollections(body: SaveSphereCollectionReorderRequest): Promise<SaveSphereCollectionsResponse>;
  /** Trashes the collection and its whole subtree (items stay members and are only hidden with it). */
  trashCollection(id: string): Promise<SaveSphereCollection>;
  restoreCollection(id: string): Promise<SaveSphereCollection>;
  listTags(): Promise<SaveSphereTagsResponse>;
  renameTag(id: string, name: string): Promise<SaveSphereTag>;
  /** Moves every item of `sourceId` to `targetId` and removes the source tag. */
  mergeTags(sourceId: string, targetId: string): Promise<SaveSphereTagMergeResponse>;
  /** Title and passage search (Milestone 869); also what the item pickers use for a title typeahead. */
  search(q: string, options?: SaveSphereSearchOptions): Promise<SaveSphereSearchResponse>;
  createLink(body: SaveSphereLinkCreateRequest): Promise<SaveSphereLink>;
  updateLinkLabel(id: string, label: string | null): Promise<SaveSphereLink>;
  deleteLink(id: string): Promise<void>;
  listLinks(id: string): Promise<SaveSphereLinksResponse>;
  listBacklinks(id: string, query?: { blockId?: string; includeTrashed?: boolean; limit?: number; cursor?: string }): Promise<SaveSphereBacklinksResponse>;
  listAttachments(id: string, options?: { trashed?: boolean | 'any' }): Promise<SaveSphereAttachmentsResponse>;
  /** The SS1 resumable chunked upload of one file (every chunk hashed, missing chunks only, retried with backoff); resolves once the Hub holds the whole blob. */
  uploadFile(file: File, options?: SaveSphereUploadOptions): Promise<SaveSphereUploaded>;
  /** Abandons an unfinished upload session (the Hub removes its staged bytes). Best effort for a cancel. */
  abortUpload(uploadId: string): Promise<void>;
  /** Adopts a completed upload as a note's `attachment`. */
  addAttachment(itemId: string, body: SaveSphereAttachmentCreateRequest): Promise<SaveSphereAttachment>;
  /** Soft remove; an `original` cannot be trashed alone (reason `invalid`). */
  trashAttachment(itemId: string, attachmentId: string): Promise<SaveSphereAttachment>;
  restoreAttachment(itemId: string, attachmentId: string): Promise<SaveSphereAttachment>;
  /**
   * Version history (Milestone 873; PD-165, PD-166, PD-170). Online only on every platform: a replica carries no history tier, so only the Hub-web adapter
   * answers and the others reject with `unavailable`. `history` pages the item's versions newest first; `compareVersions` takes version ids or `current`
   * (both ends the same source); `restoreVersion` restores a version as a forward edit behind a `pre-restore` snapshot.
   */
  history(itemId: string, page?: { limit?: number; cursor?: string }): Promise<SaveSphereHistoryResponse>;
  compareVersions(itemId: string, from: string, to: string): Promise<SaveSphereHistoryCompareResponse>;
  restoreVersion(itemId: string, versionId: string): Promise<SaveSphereHistoryRestoreResponse>;
  getHistorySettings(): Promise<SaveSphereHistorySettings>;
  /** A value under a floor is refused (kind `rejected`, the Hub's sentence as the message). */
  setHistorySettings(body: SaveSphereHistorySettingsRequest): Promise<SaveSphereHistorySettings>;
  /**
   * Trash and permanent purge (Milestone 874; PD-130, PD-167). Desktop and Hub web only (PD-177): the desktop adapter answers `unavailable` until Milestone 878 and
   * the unavailable one always does. `trashSummary` reads the trashed and purge-eligible counts; `previewPurge` (needs step-up) changes nothing and returns what a purge
   * of the selection would remove with a single-use 60-second `confirmToken` (no `itemIds`: every purge-eligible item); `purge` (needs step-up) sends the SAME selection
   * and that token and deletes for good. The Hub-web adapter asks the owner for the password when a call needs it and retries once.
   */
  trashSummary(): Promise<SaveSphereTrashSummary>;
  previewPurge(itemIds?: readonly string[]): Promise<SaveSpherePurgePreview>;
  purge(request: { readonly itemIds?: readonly string[]; readonly confirmToken: string }): Promise<SaveSpherePurgeResponse>;
}
