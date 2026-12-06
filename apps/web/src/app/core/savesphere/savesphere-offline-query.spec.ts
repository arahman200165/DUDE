import { describe, expect, it } from 'vitest';
import { buildCollectionTree, collectionScope, flattenTree, queryCachedItems, queryCachedNeedsReview, searchCachedItems, searchTerms } from './savesphere-offline-query';
import { collection, item, treeNode } from './testing/fake-savesphere-port';

const rows = [
  item('a', { title: 'Budget plan', updatedAt: '2026-12-03T10:00:00.000Z', tags: ['money'], pinned: true, collectionIds: ['c2'] }),
  item('b', { title: 'Trip notes', updatedAt: '2026-12-02T10:00:00.000Z', tags: ['travel', 'money'], collectionIds: ['c1'] }),
  item('c', { title: 'Archived idea', updatedAt: '2026-12-01T10:00:00.000Z', archived: true }),
  item('d', { title: 'Report.pdf', type: 'file', updatedAt: '2026-11-30T10:00:00.000Z', needsReview: true }),
  item('e', { title: 'Gone', trashedAt: '2026-12-02T00:00:00.000Z' }),
];
const collections = [collection('c1'), collection('c2', { parentId: 'c1' }), collection('c3')];

describe('offline list queries', () => {
  it('lists live, unarchived rows newest first and never has a next page', () => {
    const page = queryCachedItems(rows, collections);
    expect(page.items.map((r) => r.id)).toEqual(['a', 'b', 'd']);
    expect(page.nextCursor).toBeNull();
  });

  it('applies the archived view, type, tag, pinned, needs-review and sort options', () => {
    expect(queryCachedItems(rows, collections, { archived: true }).items.map((r) => r.id)).toEqual(['c']);
    expect(queryCachedItems(rows, collections, { archived: 'any' }).items).toHaveLength(4);
    expect(queryCachedItems(rows, collections, { type: 'file' }).items.map((r) => r.id)).toEqual(['d']);
    expect(queryCachedItems(rows, collections, { tag: 'MONEY' }).items.map((r) => r.id)).toEqual(['a', 'b']);
    expect(queryCachedItems(rows, collections, { pinned: true }).items.map((r) => r.id)).toEqual(['a']);
    expect(queryCachedItems(rows, collections, { needsReview: true }).items.map((r) => r.id)).toEqual(['d']);
    expect(queryCachedItems(rows, collections, { sort: 'title', direction: 'asc' }).items.map((r) => r.id)).toEqual(['a', 'd', 'b']);
    expect(queryCachedItems(rows, collections, { limit: 1 }).items.map((r) => r.id)).toEqual(['a']);
  });

  it('filters by collection with or without its descendants', () => {
    expect(queryCachedItems(rows, collections, { collectionId: 'c1', includeDescendants: true }).items.map((r) => r.id)).toEqual(['a', 'b']);
    expect(queryCachedItems(rows, collections, { collectionId: 'c1', includeDescendants: false }).items.map((r) => r.id)).toEqual(['b']);
    expect([...collectionScope(collections, 'c1', true)].sort()).toEqual(['c1', 'c2']);
  });

  it('lists the cached rows flagged for review', () => {
    expect(queryCachedNeedsReview(rows).items.map((r) => r.id)).toEqual(['d']);
  });
});

describe('offline search is a title and tag filter', () => {
  it('needs every word in the title or a tag, marks title runs and has no snippet', () => {
    const result = searchCachedItems(rows, collections, 'budget MONEY');
    expect(result.results.map((h) => h.item.id)).toEqual(['a']);
    expect(result.results[0]!.snippet).toBeNull();
    expect(result.results[0]!.titleRanges).toEqual([{ start: 0, end: 6 }]);
    expect(searchCachedItems(rows, collections, 'trav').results.map((h) => h.item.id)).toEqual(['b']);
    expect(searchCachedItems(rows, collections, 'zzz').results).toEqual([]);
    expect(searchCachedItems(rows, collections, '   ').results).toEqual([]);
  });

  it('searches archived rows too, never the trash, honors type, tag and collection and pages by offset', () => {
    expect(searchCachedItems(rows, collections, 'a', {}).results.map((h) => h.item.id)).toContain('c');
    expect(searchCachedItems(rows, collections, 'gone').results).toEqual([]);
    expect(searchCachedItems(rows, collections, 'report', { type: 'note' }).results).toEqual([]);
    expect(searchCachedItems(rows, collections, 'o', { tag: 'travel' }).results.map((h) => h.item.id)).toEqual(['b']);
    const first = searchCachedItems(rows, collections, 'a', { limit: 1 });
    expect(first.nextOffset).toBe(1);
    expect(searchCachedItems(rows, collections, 'a', { limit: 1, offset: 1 }).results).toHaveLength(1);
    expect(searchTerms('A b c d e f g h i j')).toHaveLength(8);
  });
});

describe('cached collection tree', () => {
  it('rebuilds the tree from flat rows, ordered, leaving trashed collections out and adopting orphans as roots', () => {
    const tree = buildCollectionTree([
      collection('b', { sort: 1 }),
      collection('a', { sort: 0 }),
      collection('a1', { parentId: 'a', sort: 0 }),
      collection('gone', { trashedAt: '2026-12-02T00:00:00.000Z' }),
      collection('orphan', { parentId: 'missing', sort: 2 }),
    ]);
    expect(tree.map((n) => n.id)).toEqual(['a', 'b', 'orphan']);
    expect(tree[0]!.children.map((n) => n.id)).toEqual(['a1']);
  });

  it('flattens a tree to the rows the cache stores', () => {
    const flat = flattenTree([treeNode('a', [treeNode('a1')]), treeNode('b')]);
    expect(flat.map((c) => c.id)).toEqual(['a', 'a1', 'b']);
    expect('children' in flat[0]!).toBe(false);
  });
});
