import { describe, expect, it } from 'vitest';
import type { SaveSphereCollection, SaveSphereCollectionNode } from '@dude-devtools/contracts/hub';
import { COLLECTION_DEPTH_MAX } from '@dude-devtools/savesphere/limits';
import {
  canNestUnder, descendantIds, findNode, moveTargets, nodeDepth, pathIds, reorderedIds, subtreeHeight, subtreeSize, trashPreview, trashedRoots, treeRows, validateCollectionName,
} from './savesphere-collections';

const node = (id: string, children: SaveSphereCollectionNode[] = [], trashedAt: string | null = null, parentId: string | null = null): SaveSphereCollectionNode => ({
  id, kind: parentId === null ? 'notebook' : 'collection', name: id.toUpperCase(), parentId, sort: 0, revision: 1, createdAt: 'x', updatedAt: 'x', trashedAt, children,
});
const chain = (depth: number): SaveSphereCollectionNode => {
  let current = node(`n${depth}`);
  for (let level = depth - 1; level >= 1; level--) current = node(`n${level}`, [current]);
  return current;
};

const TREE = [node('a', [node('b', [node('c')]), node('gone', [], 'old'), node('d')]), node('e')];

describe('collection tree helpers', () => {
  it('lists only the rows under expanded nodes and never trashed ones', () => {
    expect(treeRows(TREE, new Set()).map((r) => r.node.id)).toEqual(['a', 'e']);
    const rows = treeRows(TREE, new Set(['a', 'b']));
    expect(rows.map((r) => `${r.depth}:${r.node.id}`)).toEqual(['0:a', '1:b', '2:c', '1:d', '0:e']);
    expect(rows[0]).toMatchObject({ hasChildren: true, expanded: true, position: 1, setSize: 2 });
    expect(rows[3]).toMatchObject({ hasChildren: false, position: 2, setSize: 2 }); // d, with `gone` not counted
  });

  it('finds nodes, paths, depth, height and sizes', () => {
    expect(findNode(TREE, 'c')?.id).toBe('c');
    expect(findNode(TREE, 'zz')).toBeNull();
    expect(pathIds(TREE, 'c')).toEqual(['a', 'b', 'c']);
    expect(nodeDepth(TREE, 'a')).toBe(1);
    expect(nodeDepth(TREE, 'c')).toBe(3);
    expect(nodeDepth(TREE, 'nope')).toBeNull();
    expect(subtreeHeight(TREE[0]!)).toBe(3);
    expect(subtreeSize(TREE[0]!)).toBe(5);
    expect(descendantIds(TREE[0]!)).toEqual(['b', 'c', 'gone', 'd']);
  });

  it('allows a child only while the parent is above the depth limit', () => {
    expect(canNestUnder([chain(COLLECTION_DEPTH_MAX - 1)], `n${COLLECTION_DEPTH_MAX - 1}`)).toBe(true);
    const deep = [chain(COLLECTION_DEPTH_MAX)];
    expect(canNestUnder(deep, `n${COLLECTION_DEPTH_MAX}`)).toBe(false);
    expect(canNestUnder(deep, 'unknown')).toBe(false);
  });

  it('offers only moves the Hub would accept: not itself, its subtree, its parent, or past the depth limit', () => {
    const targets = (id: string) => moveTargets(TREE, id).map((t) => [t.parentId, t.label]);
    expect(targets('b')).toEqual([[null, 'Top level (as a notebook)'], ['d', 'A / D'], ['e', 'E']]);
    expect(targets('a')).toEqual([['e', 'E']]); // a is a root already; its own subtree and itself are out
    expect(targets('e')).toEqual([['a', 'A'], ['b', 'A / B'], ['c', 'A / B / C'], ['d', 'A / D']]);
    expect(moveTargets(TREE, 'missing')).toEqual([]);
    // A subtree 3 levels high can only go where its root lands at depth <= 6.
    const wide = [chain(COLLECTION_DEPTH_MAX), node('x', [node('y', [node('z')])])];
    const labels = moveTargets(wide, 'x').map((t) => t.parentId);
    expect(labels).toContain(`n${COLLECTION_DEPTH_MAX - 3}`);
    expect(labels).not.toContain(`n${COLLECTION_DEPTH_MAX - 2}`);
  });

  it('validates a name like the Hub: trimmed, 1 to 120 characters', () => {
    expect(validateCollectionName('  Projects ')).toEqual({ ok: true, name: 'Projects' });
    expect(validateCollectionName('   ')).toMatchObject({ ok: false });
    expect(validateCollectionName('x'.repeat(121))).toMatchObject({ ok: false });
    expect(validateCollectionName('x'.repeat(120))).toMatchObject({ ok: true });
  });

  it('reorders by swapping with the neighbor and says nothing at the ends', () => {
    const siblings = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    expect(reorderedIds(siblings, 'b', 'up')).toEqual(['b', 'a', 'c']);
    expect(reorderedIds(siblings, 'b', 'down')).toEqual(['a', 'c', 'b']);
    expect(reorderedIds(siblings, 'a', 'up')).toBeNull();
    expect(reorderedIds(siblings, 'c', 'down')).toBeNull();
    expect(reorderedIds(siblings, 'z', 'up')).toBeNull();
  });

  it('shows the roots of trashed subtrees, newest first', () => {
    const c = (id: string, parentId: string | null, trashedAt: string | null): SaveSphereCollection => ({
      id, kind: 'collection', name: id, parentId, sort: 0, revision: 1, createdAt: 'x', updatedAt: 'x', trashedAt,
    });
    const roots = trashedRoots([
      c('live', null, null), c('old', null, '2026-01-01'), c('oldChild', 'old', '2026-01-01'), c('new', null, '2026-02-01'),
      c('alone', 'live', '2026-01-15'), c('earlierChild', 'new', '2026-01-20'),
    ]);
    expect(roots.map((r) => r.id)).toEqual(['new', 'earlierChild', 'alone', 'old']);
  });

  it('previews a trash with the size of the subtree and says the notes are kept', () => {
    expect(trashPreview(node('x'))).toBe('Move the notebook "X" to the trash? The notes in it are not deleted; they only stop appearing in it. You can restore it from Trashed collections.');
    expect(trashPreview(TREE[0]!)).toContain('(with the 4 collections inside it)');
    expect(trashPreview(node('p', [node('q')], null, null))).toContain('(with the 1 collection inside it)');
  });
});
