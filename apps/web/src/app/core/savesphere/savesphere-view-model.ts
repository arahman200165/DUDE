import type {
  SaveSphereBacklink, SaveSphereCollectionNode, SaveSphereItem, SaveSphereItemMeta, SaveSphereItemPatch, SaveSphereItemUpdateResult, SaveSphereLink,
} from '@dude/contracts/hub';
import type { SaveSphereView } from './savesphere-filters';

/** The Hub's blob route, written out so a template can link a download without importing the contracts runtime (a spec asserts it equals `saveSphereBlobPath`). */
const BLOB_PATH = '/api/v1/savesphere/blobs';
const SHA256 = /^[0-9a-f]{64}$/;

/** Same-origin download URL of an attachment's bytes (the cookie authenticates; the Hub decides inline versus download). Null for a malformed hash. */
export const saveSphereBlobHref = (sha256: string): string | null => (SHA256.test(sha256) ? `${BLOB_PATH}/${sha256}` : null);

export const UNTITLED = 'Untitled';

export const itemTitle = (item: Pick<SaveSphereItem, 'title'>): string => (item.title.trim() === '' ? UNTITLED : item.title);

export const TYPE_LABELS: Readonly<Record<SaveSphereItem['type'], string>> = {
  note: 'Note', file: 'File', 'secure-note': 'Secure note', credential: 'Credential', 'id-record': 'ID record',
};

/** "just now", "5 min ago", "2 h ago", "3 d ago", then the date. A future or unparsable instant reads as the date text itself. */
export function formatRelativeTime(iso: string, now: number): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return iso;
  const seconds = Math.floor((now - then) / 1000);
  if (seconds < 0) return iso.slice(0, 10);
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  return days < 30 ? `${days} d ago` : iso.slice(0, 10);
}

export function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KiB`;
  if (size < 1024 * 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(size / (1024 * 1024 * 1024)).toFixed(1)} GiB`;
}

/** The badges a row shows, each a text label (color is never the only cue). */
export function itemFlags(item: SaveSphereItem): readonly string[] {
  const flags: string[] = [];
  if (item.pinned) flags.push('Pinned');
  if (item.archived) flags.push('Archived');
  if (item.trashedAt !== null) flags.push(item.purgeEligible ? 'In trash, eligible for purge' : 'In trash');
  if (item.needsReview) flags.push('Needs review');
  if (item.conflictOf !== null) flags.push('Conflict copy');
  if (item.deletedEdit) flags.push('Edited after deletion');
  return flags;
}

export interface ItemRowModel {
  readonly id: string;
  readonly title: string;
  readonly typeLabel: string;
  readonly flags: readonly string[];
  readonly tags: readonly string[];
  readonly updated: string;
  readonly updatedIso: string;
  readonly pinned: boolean;
  readonly archived: boolean;
  readonly trashed: boolean;
  readonly needsReview: boolean;
}

export function toItemRow(item: SaveSphereItem, now: number): ItemRowModel {
  return {
    id: item.id,
    title: itemTitle(item),
    typeLabel: TYPE_LABELS[item.type],
    flags: itemFlags(item),
    tags: item.tags,
    updated: formatRelativeTime(item.updatedAt, now),
    updatedIso: item.updatedAt,
    pinned: item.pinned,
    archived: item.archived,
    trashed: item.trashedAt !== null,
    needsReview: item.needsReview,
  };
}

// ---- List maintenance (pure; the store feeds these) -------------------------------------------------------------------------------------------------

export const replaceItem = (items: readonly SaveSphereItem[], item: SaveSphereItem): readonly SaveSphereItem[] => items.map((existing) => (existing.id === item.id ? item : existing));
export const removeItem = (items: readonly SaveSphereItem[], id: string): readonly SaveSphereItem[] => items.filter((existing) => existing.id !== id);

/** Appends a page, skipping an id already shown (an edit between two pages can move an item across the cursor). */
export function appendPage(existing: readonly SaveSphereItem[], page: readonly SaveSphereItem[]): readonly SaveSphereItem[] {
  const seen = new Set(existing.map((item) => item.id));
  return [...existing, ...page.filter((item) => !seen.has(item.id))];
}

/** Whether an item belongs in the list for a view (after an edit changed its archive or trash state). */
export function itemMatchesView(item: SaveSphereItem, view: SaveSphereView): boolean {
  if (view === 'trash') return item.trashedAt !== null;
  if (item.trashedAt !== null) return false;
  return view === 'archived' ? item.archived : !item.archived;
}

// ---- Metadata edits ---------------------------------------------------------------------------------------------------------------------------------

export const patchIsEmpty = (patch: SaveSphereItemPatch): boolean => Object.keys(patch).length === 0;

/** Later wins per field (tags and collections are always the full wanted set, so a later set replaces an earlier one). */
export function mergePatches(earlier: SaveSphereItemPatch | null, later: SaveSphereItemPatch): SaveSphereItemPatch {
  return earlier === null ? { ...later } : { ...earlier, ...later };
}

/** The item as the screen shows it while a patch is still on its way to the Hub. */
export function applyPatch(item: SaveSphereItem, patch: SaveSphereItemPatch | null): SaveSphereItem {
  if (patch === null) return item;
  return {
    ...item,
    ...(patch.title !== undefined ? { title: patch.title } : {}),
    ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
    ...(patch.archived !== undefined ? { archived: patch.archived } : {}),
    ...(patch.tags !== undefined ? { tags: [...patch.tags] } : {}),
    ...(patch.collectionIds !== undefined ? { collectionIds: [...patch.collectionIds] } : {}),
  };
}

/** The metadata an edit was based on, sent as `base` so a tag or collection the owner removed stays removed when the Hub merges a stale edit (PD-159). */
export const metaOf = (item: SaveSphereItem): SaveSphereItemMeta => ({
  type: item.type, title: item.title, pinned: item.pinned, archived: item.archived, needsReview: item.needsReview, trashedAt: item.trashedAt,
  collectionIds: [...item.collectionIds], tags: [...item.tags],
});

/** What to tell the owner about a save outcome, or null when it needs no words. A merge and a conflict copy are never silent (PD-159). */
export function describeUpdateStatus(result: Pick<SaveSphereItemUpdateResult, 'status'>): string | null {
  switch (result.status) {
    case 'merged':
      return 'This item changed elsewhere, so your edit was merged with it.';
    case 'conflict-copied':
      return 'Your edit conflicted with a change made elsewhere. The other version was kept as a conflict copy in Needs review.';
    default:
      return null;
  }
}

/** Tag text as the Hub stores it: NFC, lowercase, collapsed whitespace, no leading `#`, at most 64 characters. Null when nothing is left. */
export function normalizeTagInput(raw: string): string | null {
  const text = raw.normalize('NFC').trim().replace(/^#+/, '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (text === '') return null;
  return text.length > 64 ? text.slice(0, 64).trim() : text;
}

/** The tags after adding one (a duplicate or empty input changes nothing, returning null). The Hub allows at most 50. */
export function withTag(tags: readonly string[], raw: string): readonly string[] | null {
  const tag = normalizeTagInput(raw);
  if (tag === null || tags.includes(tag) || tags.length >= 50) return null;
  return [...tags, tag];
}

export const withoutTag = (tags: readonly string[], tag: string): readonly string[] => tags.filter((existing) => existing !== tag);

export const toggled = (ids: readonly string[], id: string, on: boolean): readonly string[] => (on ? (ids.includes(id) ? ids : [...ids, id]) : ids.filter((existing) => existing !== id));

// ---- Collections, links, backlinks ------------------------------------------------------------------------------------------------------------------

export interface CollectionOption {
  readonly id: string;
  readonly name: string;
  readonly depth: number;
  readonly kind: 'notebook' | 'collection';
}

/** The collection tree flattened in display order (children after their parent, trashed ones left out), for a select or a checkbox list. */
export function flattenCollections(tree: readonly SaveSphereCollectionNode[], depth = 0): readonly CollectionOption[] {
  return tree.flatMap((node) => (node.trashedAt !== null ? [] : [{ id: node.id, name: node.name, depth, kind: node.kind }, ...flattenCollections(node.children, depth + 1)]));
}

export const LINK_KIND_LABELS: Readonly<Record<SaveSphereLink['kind'], string>> = {
  wikilink: 'Wikilink', related: 'Related', source: 'Source', 'conflict-of': 'Conflict copy of', 'derived-from': 'Derived from',
};

export interface LinkRowModel {
  /** The other item, or null for an unresolved wikilink. */
  readonly itemId: string | null;
  readonly label: string;
  readonly kindLabel: string;
  readonly trashed: boolean;
}

/** An outgoing link: the title when known, else the text the wikilink named, else an honest "Linked item". `titles` holds titles fetched best-effort. */
export function toOutgoingLinkRow(link: SaveSphereLink, titles: ReadonlyMap<string, string>): LinkRowModel {
  const known = link.toItemId === null ? undefined : titles.get(link.toItemId);
  const label = link.label ?? known ?? link.targetText ?? (link.toItemId === null ? 'Unresolved link' : 'Linked item');
  return { itemId: link.toItemId, label: label.trim() === '' ? UNTITLED : label, kindLabel: LINK_KIND_LABELS[link.kind], trashed: false };
}

export function toBacklinkRow(backlink: SaveSphereBacklink): LinkRowModel {
  return { itemId: backlink.fromItemId, label: backlink.fromTitle.trim() === '' ? UNTITLED : backlink.fromTitle, kindLabel: LINK_KIND_LABELS[backlink.kind], trashed: backlink.fromTrashed };
}

/** The item ids of outgoing links whose titles are not known yet, in order, at most `limit` (the detail fetches them best-effort). */
export function unknownLinkTargets(links: readonly SaveSphereLink[], known: ReadonlyMap<string, string>, limit = 20): readonly string[] {
  const ids: string[] = [];
  for (const link of links) {
    if (link.toItemId !== null && !known.has(link.toItemId) && !ids.includes(link.toItemId)) ids.push(link.toItemId);
    if (ids.length >= limit) break;
  }
  return ids;
}
