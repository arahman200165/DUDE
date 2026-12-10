import type { CollectionRow } from './query';
import type { ItemFilter, ReplicaItem } from './types';

/**
 * Paging and filtering for the Android SaveSphere list (32-SS2, Milestone 880): the filter to a replica query, a page appended without duplicates, the notebook tree
 * flattened for a chooser and the tag chips. Pure; the screen feeds it what `MobileReplica` returns.
 */

export const LIST_PAGE_SIZE = 30;

export type ListView = 'recent' | 'pinned' | 'needs-review';
export const LIST_VIEWS: readonly { readonly id: ListView; readonly label: string }[] = [
  { id: 'recent', label: 'Recent' }, { id: 'pinned', label: 'Pinned' }, { id: 'needs-review', label: 'Needs review' },
];

export interface ListFilter {
  readonly view: ListView;
  /** A notebook (collection) and everything under it. */
  readonly collectionId?: string;
  readonly tag?: string;
}

/** The replica filter for one page. Needs review lists trashed and archived items too (a conflict copy can be either), the other views hide both. */
export function itemFilterFor(filter: ListFilter, offset: number, limit: number = LIST_PAGE_SIZE): ItemFilter {
  const base: ItemFilter = { limit, offset, sort: 'updated', direction: 'desc', ...(filter.collectionId === undefined ? {} : { collectionId: filter.collectionId, includeDescendants: true }), ...(filter.tag === undefined ? {} : { tag: filter.tag }) };
  if (filter.view === 'needs-review') return { ...base, needsReview: true, trashed: 'any', archived: 'any' };
  if (filter.view === 'pinned') return { ...base, pinned: true };
  return base;
}

export interface ListPage {
  readonly items: readonly ReplicaItem[];
  /** The offset the next page starts at. */
  readonly offset: number;
  /** A short page means there is nothing more. */
  readonly done: boolean;
}

export const EMPTY_PAGE: ListPage = { items: [], offset: 0, done: false };

/** Appends a page, skipping an id already shown (an edit between two pages can move an item across the offset); a page shorter than `limit` ends the list. */
export function appendPage(page: ListPage, next: readonly ReplicaItem[], limit: number = LIST_PAGE_SIZE): ListPage {
  const seen = new Set(page.items.map((item) => item.id));
  return { items: [...page.items, ...next.filter((item) => !seen.has(item.id))], offset: page.offset + next.length, done: next.length < limit };
}

export function emptyMessage(filter: ListFilter, hasAnyItems: boolean): string {
  if (!hasAnyItems) return 'Nothing is on this device yet. Notes appear here after the first sync, which runs while DUDE-DevTools is open on screen.';
  if (filter.view === 'needs-review') return 'Nothing needs review.';
  if (filter.view === 'pinned') return 'No pinned items match.';
  return filter.tag !== undefined || filter.collectionId !== undefined ? 'No items match this filter.' : 'No items.';
}

export interface NotebookChoice { readonly id: string; readonly name: string; readonly depth: number; readonly label: string }

/** Collections in tree order (siblings in their given order), each with its depth, so a chooser can indent. Orphans (their parent is gone) are shown at the top level. */
export function notebookChoices(collections: readonly CollectionRow[]): readonly NotebookChoice[] {
  const ids = new Set(collections.map((c) => c.id));
  const children = new Map<string | null, CollectionRow[]>();
  for (const collection of collections) {
    const parent = collection.parentId !== null && ids.has(collection.parentId) ? collection.parentId : null;
    (children.get(parent) ?? children.set(parent, []).get(parent)!).push(collection);
  }
  const out: NotebookChoice[] = [];
  const visit = (parent: string | null, depth: number, path: Set<string>): void => {
    for (const collection of children.get(parent) ?? []) {
      if (path.has(collection.id)) continue;
      out.push({ id: collection.id, name: collection.name, depth, label: `${'  '.repeat(depth)}${collection.name}` });
      visit(collection.id, depth + 1, new Set([...path, collection.id]));
    }
  };
  visit(null, 0, new Set());
  return out;
}

export interface TagChoice { readonly name: string; readonly label: string }
export const tagChoices = (tags: readonly { name: string; itemCount: number }[]): readonly TagChoice[] => tags.map((tag) => ({ name: tag.name, label: `${tag.name} (${tag.itemCount})` }));

/** Toggles a filter value: choosing the active one clears it. */
export function toggleFilter(filter: ListFilter, change: { collectionId?: string; tag?: string; view?: ListView }): ListFilter {
  const next: { view: ListView; collectionId?: string; tag?: string } = { view: change.view ?? filter.view };
  const collectionId = 'collectionId' in change ? (change.collectionId === filter.collectionId ? undefined : change.collectionId) : filter.collectionId;
  const tag = 'tag' in change ? (change.tag === filter.tag ? undefined : change.tag) : filter.tag;
  if (collectionId !== undefined) next.collectionId = collectionId;
  if (tag !== undefined) next.tag = tag;
  return next;
}
