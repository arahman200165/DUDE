import type {
  SaveSphereAttachmentsResponse,
  SaveSphereBacklinksResponse,
  SaveSphereCollectionTreeResponse,
  SaveSphereItem,
  SaveSphereItemCreateRequest,
  SaveSphereItemListOptions,
  SaveSphereItemPage,
  SaveSphereItemUpdateRequest,
  SaveSphereItemUpdateResult,
  SaveSphereLinksResponse,
  SaveSphereTagsResponse,
} from '@dude/contracts/hub';

/** Which adapter answers: the Hub-served web build, a desktop (no adapter until Milestone 878), or nothing (Pages, standalone web). */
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
 * The SaveSphere data port (32-SS2, Milestone 870): everything the destination reads and writes, typed over the `@dude/api-client` `saveSphere*` methods with
 * the credential taken out (the adapter owns it: the owner cookie plus CSRF on Hub web). `available` is synchronous so a route `canMatch`, the sidebar and the
 * palette can decide without a round trip: when it is false the destination does not exist (no link, no route, no palette entry) and every method rejects with
 * a `SaveSphereError` of kind `unavailable`. Every method rejects with a `SaveSphereError`, never a raw client error.
 */
export interface SaveSpherePort {
  readonly kind: SaveSphereHostKind;
  readonly available: boolean;
  listItems(options?: SaveSphereItemListOptions): Promise<SaveSphereItemPage>;
  getItem(id: string): Promise<SaveSphereItem>;
  createItem(body: SaveSphereItemCreateRequest): Promise<SaveSphereItem>;
  /** Always answers with the merge outcome (`applied`, `merged`, `unchanged`, or `conflict-copied` for a past-the-limit union). */
  updateItem(id: string, body: SaveSphereItemUpdateRequest): Promise<SaveSphereItemUpdateResult>;
  trashItem(id: string): Promise<SaveSphereItem>;
  restoreItem(id: string): Promise<SaveSphereItem>;
  /** Clears `needs_review` (a conflict copy or an item edited after it was deleted elsewhere). */
  resolveReview(id: string): Promise<SaveSphereItem>;
  listNeedsReview(page?: { limit?: number; cursor?: string }): Promise<SaveSphereItemPage>;
  collectionTree(): Promise<SaveSphereCollectionTreeResponse>;
  listTags(): Promise<SaveSphereTagsResponse>;
  listLinks(id: string): Promise<SaveSphereLinksResponse>;
  listBacklinks(id: string, query?: { blockId?: string; includeTrashed?: boolean; limit?: number; cursor?: string }): Promise<SaveSphereBacklinksResponse>;
  listAttachments(id: string, options?: { trashed?: boolean | 'any' }): Promise<SaveSphereAttachmentsResponse>;
}
