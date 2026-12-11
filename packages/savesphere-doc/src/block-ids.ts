import * as Y from 'yjs';
import * as random from 'lib0/random';
import { BLOCK_ID_ATTR, blockIdOf, collectBlocks, contentFragment, isBlockIdNode, isElement, isText, plainTextOf, type YContainer, type YNodeChild } from './doc.js';
import { atomIdsIn, copyInkMap, inkMapSize, isAtomName } from './ink.js';

/** Transaction origin for deterministic repairs; every replica writes the same values, so repairs converge. */
export const REPAIR_ORIGIN = 'savesphere:repair-block-ids';
export const ASSIGN_ORIGIN = 'savesphere:assign-block-ids';

export type BlockIdFactory = () => string;

/** A fresh, random block ID (about 62 bits, base 36). Randomness is lib0's; pass a factory to inject another source. */
export const randomBlockId: BlockIdFactory = () => 'b' + random.uint32().toString(36).padStart(7, '0') + random.uint32().toString(36).padStart(7, '0');

/** cyrb53 string hash: deterministic, dependency-free, 53 bits. */
export function hashString(value: string, seed = 0): number {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < value.length; i++) {
    const ch = value.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

/** The deterministic replacement ID for a duplicate: a function of the old ID and the block's order index only. */
export function deriveBlockId(oldId: string, orderIndex: number, attempt = 0): string {
  return 'd' + hashString(`${oldId}#${orderIndex}#${attempt}`).toString(36).padStart(11, '0');
}

function usedIds(fragment: Y.XmlFragment): Set<string> {
  return new Set(collectBlocks(fragment).map(block => blockIdOf(block.element)).filter((id): id is string => !!id));
}

/** Give every ID-less block an ID. Runs in one local transaction; returns how many were assigned. */
export function assignMissingBlockIds(doc: Y.Doc, makeId: BlockIdFactory = randomBlockId): number {
  const blocks = collectBlocks(contentFragment(doc));
  const missing = blocks.filter(block => !blockIdOf(block.element));
  if (missing.length === 0) return 0;
  const used = usedIds(contentFragment(doc));
  doc.transact(() => {
    for (const block of missing) {
      let id = makeId();
      while (used.has(id)) id = makeId();
      used.add(id);
      block.element.setAttribute(BLOCK_ID_ATTR, id);
    }
  }, ASSIGN_ORIGIN);
  return missing.length;
}

/** The block IDs that occur more than once, with their occurrence counts. */
export function findDuplicateBlockIds(doc: Y.Doc): Map<string, number> {
  const counts = new Map<string, number>();
  for (const block of collectBlocks(contentFragment(doc))) {
    const id = blockIdOf(block.element);
    if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  for (const [id, count] of [...counts]) if (count < 2) counts.delete(id);
  return counts;
}

export interface RepairResult {
  repaired: number;
  /** Old ID ('' when the block had none) to its derived replacement, in document order. */
  replaced: [string, string][];
}

/**
 * Repair duplicate block IDs in one local-origin transaction. The first block in document order keeps the ID; every
 * later block with the same ID gets a derived one that is a pure function of (old ID, order index), so two replicas
 * holding the same state write identical values and converge on the same IDs. Blocks without an ID get a derived one too.
 * An `inkBlock` or `image` that gets a new ID takes a copy of the strokes its old ID pointed at (a duplicate is a copy of a block, so its ink is a copy too).
 */
export function repairDuplicateBlockIds(doc: Y.Doc, origin: unknown = REPAIR_ORIGIN): RepairResult {
  const blocks = collectBlocks(contentFragment(doc));
  const seen = new Set<string>();
  const used = usedIds(contentFragment(doc));
  const edits: { element: Y.XmlElement; from: string; to: string }[] = [];
  for (const block of blocks) {
    const id = blockIdOf(block.element);
    if (id && !seen.has(id)) {
      seen.add(id);
      continue;
    }
    const from = id ?? '';
    let attempt = 0;
    let next = deriveBlockId(from, block.index, attempt);
    while (used.has(next)) next = deriveBlockId(from, block.index, ++attempt);
    used.add(next);
    seen.add(next);
    edits.push({ element: block.element, from, to: next });
  }
  if (edits.length === 0) return { repaired: 0, replaced: [] };
  doc.transact(() => {
    for (const edit of edits) {
      edit.element.setAttribute(BLOCK_ID_ATTR, edit.to);
      if (edit.from !== '' && isAtomName(edit.element.nodeName) && inkMapSize(doc, edit.from) > 0 && inkMapSize(doc, edit.to) === 0) copyInkMap(doc, edit.from, doc, edit.to);
    }
  }, origin);
  return { repaired: edits.length, replaced: edits.map(edit => [edit.from, edit.to] as [string, string]) };
}

interface DeltaOp {
  insert?: unknown;
  attributes?: Record<string, unknown>;
  retain?: number;
}

function sliceDelta(delta: DeltaOp[], from: number): DeltaOp[] {
  const out: DeltaOp[] = [];
  let pos = 0;
  for (const op of delta) {
    if (typeof op.insert !== 'string') continue;
    const end = pos + op.insert.length;
    if (end > from) {
      const piece = op.insert.slice(Math.max(0, from - pos));
      out.push(op.attributes ? { insert: piece, attributes: op.attributes } : { insert: piece });
    }
    pos = end;
  }
  return out;
}

function indexIn(parent: YContainer, child: Y.XmlElement): number {
  const index = parent.toArray().indexOf(child);
  if (index < 0) throw new Error('block is not a child of its parent');
  return index;
}

function rootOf(node: Y.XmlElement): Y.XmlFragment | null {
  let current: unknown = node;
  while (current instanceof Y.XmlElement) current = current.parent;
  return current instanceof Y.XmlFragment ? current : null;
}

function inTransaction(owner: { doc: Y.Doc | null }, run: () => void): void {
  if (owner.doc) owner.doc.transact(run);
  else run();
}

/**
 * Split a text-only block at a plain-text offset. The first half keeps its ID; the second half gets a new one.
 * This is the Y-level reference for the rule; the editor performs the same rule through ProseMirror.
 */
export function splitBlock(block: Y.XmlElement, offset: number, makeId: BlockIdFactory = randomBlockId): Y.XmlElement {
  const parent = block.parent as YContainer | null;
  if (!parent) throw new Error('splitBlock: block is not attached');
  const text = block.get(0);
  if (!isText(text)) throw new Error('splitBlock: only text-only blocks are supported');
  const total = plainTextOf(text).length;
  const at = Math.max(0, Math.min(offset, total));
  const tail = sliceDelta(text.toDelta() as DeltaOp[], at);
  const second = new Y.XmlElement(block.nodeName);
  for (const [key, value] of Object.entries(block.getAttributes())) if (key !== BLOCK_ID_ATTR) second.setAttribute(key, value as string);
  const root = rootOf(block);
  const ids = root ? usedIds(root) : new Set<string>();
  let id = makeId();
  while (ids.has(id)) id = makeId();
  second.setAttribute(BLOCK_ID_ATTR, id);
  const secondText = new Y.XmlText();
  inTransaction(block as unknown as { doc: Y.Doc | null }, () => {
    parent.insert(indexIn(parent, block) + 1, [second]);
    second.insert(0, [secondText]);
    secondText.applyDelta(tail);
    text.delete(at, total - at);
  });
  return second;
}

/** Merge `second` into `first` (same parent): the first block keeps its ID and the second goes away. */
export function mergeBlocks(first: Y.XmlElement, second: Y.XmlElement): void {
  const parent = first.parent as YContainer | null;
  if (!parent || second.parent !== parent) throw new Error('mergeBlocks: blocks must share a parent');
  if (isAtomName(first.nodeName) || isAtomName(second.nodeName)) throw new Error('mergeBlocks: an ink block or an image is never merged into text');
  const a = first.get(0);
  const b = second.get(0);
  inTransaction(first as unknown as { doc: Y.Doc | null }, () => {
    if (isText(a) && isText(b)) a.applyDelta([{ retain: plainTextOf(a).length }, ...(b.toDelta() as DeltaOp[])]);
    parent.delete(indexIn(parent, second), 1);
  });
}

/**
 * Insert a clone of a block (as a paste would). Any block ID in the clone that is already used in the target document is
 * regenerated; unique IDs are kept. The strokes of a pasted `inkBlock` or `image` are copied from the source's document (when it has one) to the ink map of the clone's ID.
 */
export function pasteBlock(target: Y.XmlFragment, index: number, source: Y.XmlElement, makeId: BlockIdFactory = randomBlockId): Y.XmlElement {
  const clone = source.clone() as Y.XmlElement;
  const used = usedIds(target);
  const fix = (node: Y.XmlElement): void => {
    if (isBlockIdNode(node)) {
      const id = blockIdOf(node);
      if (!id || used.has(id)) {
        let next = makeId();
        while (used.has(next)) next = makeId();
        node.setAttribute(BLOCK_ID_ATTR, next);
        used.add(next);
      } else used.add(id);
    }
    node.forEach((child: YNodeChild) => {
      if (isElement(child)) fix(child);
    });
  };
  // A clone cannot be inspected until it is integrated, so insert it and fix colliding IDs in the same transaction.
  inTransaction(target as unknown as { doc: Y.Doc | null }, () => {
    target.insert(index, [clone]);
    const before = atomIdsIn(clone);
    fix(clone);
    const after = atomIdsIn(clone);
    const from = source.doc;
    const to = target.doc;
    if (from && to) {
      before.forEach((oldId, i) => {
        const newId = after[i];
        if (newId !== undefined && (newId !== oldId || from !== to) && inkMapSize(from, oldId) > 0) copyInkMap(from, oldId, to, newId);
      });
    }
  });
  return clone;
}
