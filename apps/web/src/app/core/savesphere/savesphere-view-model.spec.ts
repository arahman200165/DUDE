import { describe, expect, it } from 'vitest';
import { saveSphereBlobPath, type SaveSphereBacklink, type SaveSphereCollectionNode, type SaveSphereLink } from '@dude/contracts/hub';
import { item } from './testing/fake-savesphere-port';
import {
  UNTITLED, appendPage, applyPatch, describeUpdateStatus, flattenCollections, formatBytes, formatRelativeTime, itemFlags, itemMatchesView, itemTitle, mergePatches, metaOf,
  normalizeTagInput, patchIsEmpty, removeItem, replaceItem, saveSphereBlobHref, toBacklinkRow, toItemRow, toOutgoingLinkRow, toggled, unknownLinkTargets, withTag, withoutTag,
} from './savesphere-view-model';

const NOW = Date.parse('2026-12-06T12:00:00.000Z');

describe('SaveSphere view model', () => {
  it('builds the blob download path the contract does, and refuses a malformed hash', () => {
    const sha = 'a'.repeat(64);
    expect(saveSphereBlobHref(sha)).toBe(saveSphereBlobPath(sha));
    expect(saveSphereBlobHref('../etc/passwd')).toBeNull();
    expect(saveSphereBlobHref('A'.repeat(64))).toBeNull();
  });

  it('formats relative times and sizes', () => {
    expect(formatRelativeTime('2026-12-06T11:59:30.000Z', NOW)).toBe('just now');
    expect(formatRelativeTime('2026-12-06T11:55:00.000Z', NOW)).toBe('5 min ago');
    expect(formatRelativeTime('2026-12-06T09:00:00.000Z', NOW)).toBe('3 h ago');
    expect(formatRelativeTime('2026-12-03T12:00:00.000Z', NOW)).toBe('3 d ago');
    expect(formatRelativeTime('2026-09-01T12:00:00.000Z', NOW)).toBe('2026-09-01');
    expect(formatRelativeTime('2027-01-01T00:00:00.000Z', NOW)).toBe('2027-01-01');
    expect(formatRelativeTime('garbage', NOW)).toBe('garbage');
    expect([formatBytes(12), formatBytes(2048), formatBytes(5 * 1024 * 1024)]).toEqual(['12 B', '2.0 KiB', '5.0 MiB']);
  });

  it('shows an empty title as Untitled and every state as a text flag', () => {
    expect(itemTitle(item('a', { title: '  ' }))).toBe(UNTITLED);
    const flags = itemFlags(item('a', { pinned: true, archived: true, trashedAt: '2026-12-05T00:00:00.000Z', purgeEligible: true, needsReview: true, conflictOf: 'b', deletedEdit: true }));
    expect(flags).toEqual(['Pinned', 'Archived', 'In trash, eligible for purge', 'Needs review', 'Conflict copy', 'Edited after deletion']);
    expect(toItemRow(item('a', { type: 'file', tags: ['x'] }), NOW)).toMatchObject({ typeLabel: 'File', tags: ['x'], trashed: false, updated: '5 d ago' });
  });

  it('maintains a list: replace, remove, and append without duplicates', () => {
    const list = [item('a'), item('b')];
    expect(replaceItem(list, item('b', { title: 'New' })).map((i) => i.title)).toEqual(['Title a', 'New']);
    expect(removeItem(list, 'a').map((i) => i.id)).toEqual(['b']);
    expect(appendPage(list, [item('b'), item('c')]).map((i) => i.id)).toEqual(['a', 'b', 'c']);
  });

  it('decides which view an edited item belongs to', () => {
    expect(itemMatchesView(item('a'), 'active')).toBe(true);
    expect(itemMatchesView(item('a', { archived: true }), 'active')).toBe(false);
    expect(itemMatchesView(item('a', { archived: true }), 'archived')).toBe(true);
    expect(itemMatchesView(item('a', { trashedAt: 'x' }), 'trash')).toBe(true);
    expect(itemMatchesView(item('a', { trashedAt: 'x', archived: true }), 'archived')).toBe(false);
  });

  it('coalesces patches with the later field winning and applies one locally', () => {
    expect(patchIsEmpty({})).toBe(true);
    const merged = mergePatches({ title: 'a', tags: ['x'] }, { title: 'b', pinned: true });
    expect(merged).toEqual({ title: 'b', tags: ['x'], pinned: true });
    expect(mergePatches(null, { title: 'z' })).toEqual({ title: 'z' });
    const base = item('a');
    expect(applyPatch(base, null)).toBe(base);
    expect(applyPatch(base, merged)).toMatchObject({ title: 'b', tags: ['x'], pinned: true, revision: 1 });
    expect(metaOf(item('a', { tags: ['t'], collectionIds: ['c'] }))).toMatchObject({ type: 'note', tags: ['t'], collectionIds: ['c'], trashedAt: null });
  });

  it('words a merge and a conflict copy, and stays quiet otherwise', () => {
    expect(describeUpdateStatus({ status: 'applied' })).toBeNull();
    expect(describeUpdateStatus({ status: 'unchanged' })).toBeNull();
    expect(describeUpdateStatus({ status: 'merged' })).toContain('merged');
    expect(describeUpdateStatus({ status: 'conflict-copied' })).toContain('conflict copy');
  });

  it('normalizes tag input the way the Hub stores it and refuses duplicates', () => {
    expect(normalizeTagInput('  #Reading   List ')).toBe('reading list');
    expect(normalizeTagInput('  #  ')).toBeNull();
    expect(normalizeTagInput('x'.repeat(100))).toHaveLength(64);
    expect(withTag(['a'], 'B')).toEqual(['a', 'b']);
    expect(withTag(['a'], '#A')).toBeNull();
    expect(withTag(Array.from({ length: 50 }, (_, i) => `t${i}`), 'new')).toBeNull();
    expect(withoutTag(['a', 'b'], 'a')).toEqual(['b']);
    expect(toggled(['a'], 'b', true)).toEqual(['a', 'b']);
    expect(toggled(['a', 'b'], 'a', false)).toEqual(['b']);
  });

  it('flattens the collection tree in display order and skips trashed collections', () => {
    const node = (id: string, children: SaveSphereCollectionNode[] = [], trashedAt: string | null = null): SaveSphereCollectionNode => ({
      id, kind: 'notebook', name: id.toUpperCase(), parentId: null, sort: 0, revision: 1, createdAt: 'x', updatedAt: 'x', trashedAt, children,
    });
    const flat = flattenCollections([node('a', [node('b', [node('c')]), node('gone', [], 'x')]), node('d')]);
    expect(flat.map((c) => `${c.depth}:${c.id}`)).toEqual(['0:a', '1:b', '2:c', '0:d']);
  });

  it('labels links from known titles, wikilink text, or an honest fallback', () => {
    const link = (overrides: Partial<SaveSphereLink>): SaveSphereLink => ({
      id: 'l', kind: 'wikilink', source: 'wikilink', fromItemId: 'a', fromBlockId: null, toItemId: 'b', toBlockId: null, targetText: null, label: null, createdAt: 'x', ...overrides,
    });
    const titles = new Map([['b', 'Beta']]);
    expect(toOutgoingLinkRow(link({}), titles)).toMatchObject({ itemId: 'b', label: 'Beta', kindLabel: 'Wikilink' });
    expect(toOutgoingLinkRow(link({ toItemId: 'zz' }), titles).label).toBe('Linked item');
    expect(toOutgoingLinkRow(link({ toItemId: null, targetText: 'Ghost' }), titles)).toMatchObject({ itemId: null, label: 'Ghost' });
    expect(toOutgoingLinkRow(link({ toItemId: null }), titles).label).toBe('Unresolved link');
    expect(toOutgoingLinkRow(link({ label: 'see also', kind: 'related' }), titles).label).toBe('see also');
    expect(unknownLinkTargets([link({}), link({ toItemId: 'c' }), link({ toItemId: 'c' }), link({ toItemId: null })], titles)).toEqual(['c']);
    const backlink: SaveSphereBacklink = { linkId: 'l', kind: 'source', source: 'manual', label: null, fromItemId: 'q', fromTitle: '', fromTrashed: true, fromBlockId: null, toBlockId: null, createdAt: 'x' };
    expect(toBacklinkRow(backlink)).toEqual({ itemId: 'q', label: UNTITLED, kindLabel: 'Source', trashed: true });
  });
});
