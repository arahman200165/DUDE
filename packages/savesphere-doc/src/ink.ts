import * as Y from 'yjs';
import { InkStore, inkPaths, measureInkMap, renderInkSvg } from '@dude-devtools/savesphere-ink';
import type { InkUsage } from '@dude-devtools/savesphere-ink';
import { IMAGE_NODE_NAME, INK_BLOCK_NODE_NAME, INK_MAP_PREFIX, INK_RECOGNITION_PREFIX, blockIdOf, collectBlocks, contentFragment, inkMapName, isElement, recognitionMapName, type YNodeChild } from './doc.js';

/**
 * The ink side of a rich note (32-SS4, Milestone 969, PD-223). The `inkBlock` and `image` nodes are atoms with a block ID; their strokes live in a root `Y.Map` named
 * `ink:<blockId>` of the same `Y.Doc`, outside the `Y.XmlFragment`. This module is the document-level bookkeeping around those maps: which maps exist, which ones lost their block,
 * copying a map when a block is copied, and the flattened SVG a Markdown export carries. The strokes themselves (codec, merge rules, limits) belong to `@dude-devtools/savesphere-ink`.
 */

/** The node names that are atoms with a stroke map. */
export const ATOM_NODE_NAMES: readonly string[] = [INK_BLOCK_NODE_NAME, IMAGE_NODE_NAME];
export const isAtomName = (name: string): boolean => ATOM_NODE_NAMES.includes(name);

/** The block ID an ink map name belongs to, or undefined for a name that is not an ink map. */
export function blockIdOfInkMap(name: string): string | undefined {
  return name.startsWith(INK_MAP_PREFIX) && name.length > INK_MAP_PREFIX.length ? name.slice(INK_MAP_PREFIX.length) : undefined;
}

/** The block ID a recognition record map (\`inktext:<blockId>\`) belongs to, or undefined for a name that is not one. */
export function blockIdOfRecognitionMap(name: string): string | undefined {
  return name.startsWith(INK_RECOGNITION_PREFIX) && name.length > INK_RECOGNITION_PREFIX.length ? name.slice(INK_RECOGNITION_PREFIX.length) : undefined;
}

/** The names of the recognition record maps the document holds (Milestone 973). */
export function recognitionMapNames(doc: Y.Doc): string[] {
  return [...doc.share.keys()].filter((name) => blockIdOfRecognitionMap(name) !== undefined);
}

function recordMap(doc: Y.Doc, blockId: string): Y.Map<unknown> {
  return doc.getMap<unknown>(recognitionMapName(blockId));
}

/** The names of the ink maps the document holds (a map that exists only because something asked for it counts too; see `orphanedInkMaps` for the ones with content). */
export function inkMapNames(doc: Y.Doc): string[] {
  return [...doc.share.keys()].filter((name) => blockIdOfInkMap(name) !== undefined);
}

function strokeMap(doc: Y.Doc, name: string): Y.Map<Y.Map<unknown>> {
  return doc.getMap<Y.Map<unknown>>(name);
}

/** The atom blocks (`inkBlock` and `image`) of the live content, in document order. */
export function atomBlocks(doc: Y.Doc): Array<{ element: Y.XmlElement; blockId: string | undefined }> {
  return collectBlocks(contentFragment(doc)).filter((block) => isAtomName(block.element.nodeName)).map((block) => ({ element: block.element, blockId: blockIdOf(block.element) }));
}

/** The block IDs of every atom inside `node` (itself included). */
export function atomIdsIn(node: YNodeChild): string[] {
  const out: string[] = [];
  const visit = (current: YNodeChild): void => {
    if (!isElement(current)) return;
    if (isAtomName(current.nodeName)) {
      const id = blockIdOf(current);
      if (id !== undefined) out.push(id);
    }
    current.forEach((child: YNodeChild) => visit(child));
  };
  visit(node);
  return out;
}

/** How many entries the ink map of a block holds (0 for a map that does not exist). */
export function inkMapSize(doc: Y.Doc, blockId: string): number {
  return strokeMap(doc, inkMapName(blockId)).size;
}

export interface OrphanedInk {
  blockId: string;
  /** The strokes map (`ink:<blockId>`). */
  mapName: string;
  /** Strokes left in it; 0 when only a recognition record (`inktext:<blockId>`) was left behind. */
  strokes: number;
}

/**
 * The ink maps that hold strokes, and the recognition records (Milestone 973), whose `inkBlock` or `image` no longer exists in the content (a block deleted in the text, or a concurrent
 * delete that won against an added stroke). A record with no strokes map left is listed with `strokes: 0`.
 */
export function orphanedInkMaps(doc: Y.Doc): OrphanedInk[] {
  const live = new Set(atomBlocks(doc).map((block) => block.blockId).filter((id): id is string => id !== undefined));
  const byBlock = new Map<string, OrphanedInk>();
  for (const mapName of inkMapNames(doc)) {
    const blockId = blockIdOfInkMap(mapName)!;
    if (live.has(blockId)) continue;
    const strokes = strokeMap(doc, mapName).size;
    if (strokes > 0) byBlock.set(blockId, { blockId, mapName, strokes });
  }
  for (const name of recognitionMapNames(doc)) {
    const blockId = blockIdOfRecognitionMap(name)!;
    if (live.has(blockId) || byBlock.has(blockId)) continue;
    if (recordMap(doc, blockId).size > 0) byBlock.set(blockId, { blockId, mapName: inkMapName(blockId), strokes: 0 });
  }
  return [...byBlock.values()].sort((a, b) => (a.mapName < b.mapName ? -1 : a.mapName > b.mapName ? 1 : 0));
}

export const INK_COLLECT_ORIGIN = 'savesphere:collect-orphaned-ink';

/** Clears every orphaned ink map and its recognition record in one transaction (the Hub materializer calls this). Returns the containers cleared; nothing is written when there are none. */
export function collectOrphanedInk(doc: Y.Doc, origin: unknown = INK_COLLECT_ORIGIN): OrphanedInk[] {
  const orphans = orphanedInkMaps(doc);
  if (orphans.length === 0) return orphans;
  doc.transact(() => {
    for (const orphan of orphans) {
      strokeMap(doc, orphan.mapName).clear();
      recordMap(doc, orphan.blockId).clear();
    }
  }, origin);
  return orphans;
}

/** Remove a block from its parent; an atom's strokes and recognition record go with it, in the same transaction. */
export function deleteBlockWithInk(block: Y.XmlElement): void {
  const parent = block.parent as Y.XmlFragment | Y.XmlElement | null;
  if (!parent) throw new Error('deleteBlockWithInk: block is not attached');
  const index = parent.toArray().indexOf(block);
  if (index < 0) throw new Error('deleteBlockWithInk: block is not a child of its parent');
  const doc = block.doc;
  const ids = atomIdsIn(block);
  const run = (): void => {
    parent.delete(index, 1);
    if (doc) {
      for (const id of ids) {
        strokeMap(doc, inkMapName(id)).clear();
        recordMap(doc, id).clear();
      }
    }
  };
  if (doc) doc.transact(run);
  else run();
}

/** A deep copy of one ink container: every stroke entry (a nested map) and every plain value is cloned, so the copy shares no Yjs structure with the source. */
function cloneEntries(from: Y.Map<unknown>): Array<[string, unknown]> {
  const out: Array<[string, unknown]> = [];
  from.forEach((value, key) => out.push([key, value instanceof Y.AbstractType ? (value as Y.Map<unknown>).clone() : value]));
  return out;
}

/**
 * Replace the contents of the target ink container with a copy of the source's: the strokes map (and anything kept beside the strokes) and the recognition record. The copy keeps every stroke
 * ID and byte, so the record's stroke hash still matches and the copy is not stale. One transaction of the target document. Returns the number of strokes copied.
 */
export function copyInkMap(from: Y.Doc, fromBlockId: string, to: Y.Doc, toBlockId: string): number {
  const source = strokeMap(from, inkMapName(fromBlockId));
  const target = strokeMap(to, inkMapName(toBlockId));
  const entries = cloneEntries(source as unknown as Y.Map<unknown>);
  const record = from.share.has(recognitionMapName(fromBlockId)) ? cloneEntries(recordMap(from, fromBlockId)) : [];
  to.transact(() => {
    target.clear();
    for (const [key, value] of entries) (target as unknown as Y.Map<unknown>).set(key, value);
    const recordTarget = recordMap(to, toBlockId);
    recordTarget.clear();
    for (const [key, value] of record) recordTarget.set(key, value);
  });
  return entries.length;
}

/** The ink of the document: strokes and encoded bytes across every ink map (orphaned ones included, they still occupy state until collected). */
export function measureDocInk(doc: Y.Doc): InkUsage {
  const total: InkUsage = { strokes: 0, bytes: 0 };
  for (const name of inkMapNames(doc)) {
    const usage = measureInkMap(strokeMap(doc, name));
    total.strokes += usage.strokes;
    total.bytes += usage.bytes;
  }
  return total;
}

// ---- export sidecars -------------------------------------------------------------------------------------------------------------------------------------------

/** What an exported ink block or image overlay is called inside the sidecar directory. */
export const inkSidecarFileName = (blockId: string): string => `${blockId}.svg`;
/** The sidecar directory name suffix: `<item>.ink`. */
export const INK_SIDECAR_DIR_SUFFIX = '.ink';
/** The directory name used when the caller does not know the item's file name (the document form of the Markdown; the mirror and the exporter rewrite it). */
export const DEFAULT_INK_SIDECAR_DIR = `item${INK_SIDECAR_DIR_SUFFIX}`;
/** Width an empty or narrow ink block is exported at. */
export const INK_EXPORT_MIN_WIDTH = 800;
const INK_EXPORT_PAD = 8;

export interface InkSidecar {
  blockId: string;
  kind: 'ink-block' | 'image-overlay';
  /** `<blockId>.svg`. */
  fileName: string;
  /** A complete SVG document. Strokes keep their stored colour; `auto` is exported as the fixed `#000000` (this is content data in a file, not UI). */
  svg: string;
}

function strokesOf(doc: Y.Doc, blockId: string) {
  return new InkStore(doc, { container: strokeMap(doc, inkMapName(blockId)) }).strokes();
}

/**
 * The SVG files a Markdown export of the document needs: one per `inkBlock` (even an empty one, so its link never dangles) and one per `image` whose overlay holds strokes, rendered
 * with `@dude-devtools/savesphere-ink`. The view box starts at the container origin: an ink block is as wide as its strokes or `INK_EXPORT_MIN_WIDTH` and as tall as its `height`
 * attribute or its strokes; an image overlay covers the strokes' extent in the image's pixel space, anchored at the image's top-left corner.
 */
export function inkSidecarsOf(doc: Y.Doc): InkSidecar[] {
  const out: InkSidecar[] = [];
  for (const { element, blockId } of atomBlocks(doc)) {
    if (blockId === undefined) continue;
    const strokes = strokesOf(doc, blockId);
    const isInk = element.nodeName === INK_BLOCK_NODE_NAME;
    if (!isInk && strokes.length === 0) continue;
    let x1 = 0;
    let y1 = 0;
    for (const path of inkPaths(strokes, { autoColor: '#000000' })) {
      x1 = Math.max(x1, path.bounds[2]);
      y1 = Math.max(y1, path.bounds[3]);
    }
    const rawHeight = Number(element.getAttribute('height'));
    const height = Math.max(1, Math.ceil(Math.max(y1 + INK_EXPORT_PAD, Number.isFinite(rawHeight) && isInk ? rawHeight : 0)));
    const width = Math.max(isInk ? INK_EXPORT_MIN_WIDTH : 1, Math.ceil(x1 + INK_EXPORT_PAD));
    const svg = renderInkSvg(strokes, { autoColor: '#000000', viewBox: { x: 0, y: 0, width, height } });
    out.push({ blockId, kind: isInk ? 'ink-block' : 'image-overlay', fileName: inkSidecarFileName(blockId), svg });
  }
  return out;
}

/** The sidecars of a stored note state (`Y.encodeStateAsUpdate` bytes). */
export function inkSidecarsOfState(state: Uint8Array): InkSidecar[] {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, state);
    return inkSidecarsOf(doc);
  } finally {
    doc.destroy();
  }
}
