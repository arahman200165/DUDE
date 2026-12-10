import type { SaveSphereCollection, SaveSphereCollectionNode } from '@dude-devtools/contracts/hub';
import { COLLECTION_DEPTH_MAX, COLLECTION_NAME_MAX_LENGTH } from '@dude-devtools/savesphere/limits';

/**
 * The notebook and collection tree as screens need it (Milestone 872, pure): visible rows, depth and height arithmetic for the nesting limit, the places a
 * collection can move to, sibling reordering and the roots of the trashed subtrees. A root is a notebook and a nested one a collection (the Hub derives `kind`);
 * the Hub still decides every change, these only keep the UI from offering what it would refuse.
 */

export interface TreeRow {
  readonly node: SaveSphereCollectionNode;
  readonly depth: number;
  readonly hasChildren: boolean;
  readonly expanded: boolean;
  /** 1-based position among the siblings, for the tree's `aria-posinset` and `aria-setsize`. */
  readonly position: number;
  readonly setSize: number;
}

/** The rows currently visible: a node's children follow it only while it is in `expanded`. Trashed nodes never appear in the live tree. */
export function treeRows(tree: readonly SaveSphereCollectionNode[], expanded: ReadonlySet<string>, depth = 0): readonly TreeRow[] {
  const live = tree.filter((node) => node.trashedAt === null);
  return live.flatMap((node, index) => {
    const children = node.children.filter((child) => child.trashedAt === null);
    const open = expanded.has(node.id);
    const row: TreeRow = { node, depth, hasChildren: children.length > 0, expanded: open, position: index + 1, setSize: live.length };
    return [row, ...(open && children.length > 0 ? treeRows(children, expanded, depth + 1) : [])];
  });
}

export function findNode(tree: readonly SaveSphereCollectionNode[], id: string): SaveSphereCollectionNode | null {
  for (const node of tree) {
    if (node.id === id) return node;
    const inside = findNode(node.children, id);
    if (inside !== null) return inside;
  }
  return null;
}

/** The ids on the way from the root to `id`, inclusive (so its ancestors are `slice(0, -1)`), or null when it is not in the tree. */
export function pathIds(tree: readonly SaveSphereCollectionNode[], id: string): readonly string[] | null {
  for (const node of tree) {
    if (node.id === id) return [node.id];
    const inside = pathIds(node.children, id);
    if (inside !== null) return [node.id, ...inside];
  }
  return null;
}

/** Depth of a node, a root being 1 (the same count as `COLLECTION_DEPTH_MAX`); null when it is not in the tree. */
export function nodeDepth(tree: readonly SaveSphereCollectionNode[], id: string): number | null {
  return pathIds(tree, id)?.length ?? null;
}

/** Levels in the subtree under and including a node (a leaf is 1). */
export function subtreeHeight(node: SaveSphereCollectionNode): number {
  return 1 + node.children.reduce((deepest, child) => Math.max(deepest, subtreeHeight(child)), 0);
}

/** Collections in the subtree, the node itself included. */
export function subtreeSize(node: SaveSphereCollectionNode): number {
  return 1 + node.children.reduce((sum, child) => sum + subtreeSize(child), 0);
}

export function descendantIds(node: SaveSphereCollectionNode): readonly string[] {
  return node.children.flatMap((child) => [child.id, ...descendantIds(child)]);
}

/** A new collection under `parent` would be at depth `depth(parent) + 1`. */
export function canNestUnder(tree: readonly SaveSphereCollectionNode[], parentId: string): boolean {
  const depth = nodeDepth(tree, parentId);
  return depth !== null && depth < COLLECTION_DEPTH_MAX;
}

export interface MoveTarget {
  /** Null moves to the top level (it becomes a notebook). */
  readonly parentId: string | null;
  readonly label: string;
}

/**
 * Where `id` can move: the top level (unless it is already there) and every live collection that is neither the node, nor inside it, nor already its parent,
 * and that is shallow enough for the whole subtree to still fit under the depth limit. The labels are paths ("Work / Projects").
 */
export function moveTargets(tree: readonly SaveSphereCollectionNode[], id: string): readonly MoveTarget[] {
  const node = findNode(tree, id);
  const path = pathIds(tree, id);
  if (node === null || path === null) return [];
  const currentParent = path.length > 1 ? path[path.length - 2]! : null;
  const blocked = new Set([id, ...descendantIds(node)]);
  const height = subtreeHeight(node);
  const targets: MoveTarget[] = currentParent === null ? [] : [{ parentId: null, label: 'Top level (as a notebook)' }];
  const visit = (nodes: readonly SaveSphereCollectionNode[], prefix: string, depth: number): void => {
    for (const candidate of nodes) {
      if (candidate.trashedAt !== null || blocked.has(candidate.id)) continue;
      const label = prefix === '' ? candidate.name : `${prefix} / ${candidate.name}`;
      if (candidate.id !== currentParent && depth + height <= COLLECTION_DEPTH_MAX) targets.push({ parentId: candidate.id, label });
      visit(candidate.children, label, depth + 1);
    }
  };
  visit(tree, '', 1);
  return targets;
}

export type NameCheck = { readonly ok: true; readonly name: string } | { readonly ok: false; readonly message: string };

/** A notebook or collection name: trimmed, 1 to 120 characters. */
export function validateCollectionName(raw: string): NameCheck {
  const name = raw.trim();
  if (name === '') return { ok: false, message: 'Give it a name.' };
  if (name.length > COLLECTION_NAME_MAX_LENGTH) return { ok: false, message: `Names are at most ${COLLECTION_NAME_MAX_LENGTH} characters.` };
  return { ok: true, name };
}

/** The full sibling order after moving `id` one place up or down, or null when it is already at that end (or not among them). */
export function reorderedIds(siblings: readonly { readonly id: string }[], id: string, direction: 'up' | 'down'): readonly string[] | null {
  const ids = siblings.map((sibling) => sibling.id);
  const from = ids.indexOf(id);
  const to = direction === 'up' ? from - 1 : from + 1;
  if (from < 0 || to < 0 || to >= ids.length) return null;
  [ids[from], ids[to]] = [ids[to]!, ids[from]!];
  return ids;
}

/**
 * The collections to offer for restoring: the roots of each trashed subtree (a trashed collection whose parent is trashed too, under the same stamp, came
 * back with that parent, and restoring the parent brings it). Newest first.
 */
export function trashedRoots(all: readonly SaveSphereCollection[]): readonly SaveSphereCollection[] {
  const byId = new Map(all.map((collection) => [collection.id, collection]));
  return all
    .filter((collection) => {
      if (collection.trashedAt === null) return false;
      const parent = collection.parentId === null ? undefined : byId.get(collection.parentId);
      return parent === undefined || parent.trashedAt !== collection.trashedAt;
    })
    .sort((a, b) => (b.trashedAt ?? '').localeCompare(a.trashedAt ?? '') || a.name.localeCompare(b.name));
}

/** How many collections a trash of this node takes with it, in words (the preview before the confirm). */
export function trashPreview(node: SaveSphereCollectionNode): string {
  const size = subtreeSize(node);
  const what = node.kind === 'notebook' ? 'notebook' : 'collection';
  const inside = size > 1 ? ` (with the ${size - 1} ${size - 1 === 1 ? 'collection' : 'collections'} inside it)` : '';
  return `Move the ${what} "${node.name}"${inside} to the trash? The notes in it are not deleted; they only stop appearing in it. You can restore it from Trashed collections.`;
}
