import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { BLOCK_ID_ATTR, BLOCK_ID_NODE_NAMES, blockIdOf, collectBlocks, contentFragment, createNoteDoc, inkMapName } from './doc.js';
import { assignMissingBlockIds, findDuplicateBlockIds, mergeBlocks, pasteBlock, repairDuplicateBlockIds, splitBlock } from './block-ids.js';
import { atomBlocks, collectOrphanedInk, copyInkMap, deleteBlockWithInk, inkMapNames, inkSidecarsOf, measureDocInk, orphanedInkMaps } from './ink.js';
import { extractFromDoc } from './extract.js';
import { measureDoc } from './size.js';
import { forkSnapshot, restoreAsBatchedForwardEdit, restoreAsForwardEdit } from './snapshot.js';
import { addInk, imageNode, inkBlockNode, paragraph, penStroke, sequentialIds, sync } from './__fixtures__/note-builder.js';

const SHA = 'a'.repeat(64);
const strokeKeys = (doc: Y.Doc, id: string): string[] => [...doc.getMap(inkMapName(id)).keys()].sort();
const ids = (doc: Y.Doc): string[] => collectBlocks(contentFragment(doc)).map((b) => blockIdOf(b.element) ?? '');

function hybrid(): Y.Doc {
  const doc = createNoteDoc();
  contentFragment(doc).insert(0, [paragraph('before', 'p1'), inkBlockNode('ink1'), imageNode('img1', SHA, 'a chart'), paragraph('after', 'p2')]);
  addInk(doc, 'ink1', [penStroke('s1'), penStroke('s2', 10, 40)]);
  addInk(doc, 'img1', [penStroke('o1', 30, 30, 8, '#ff0000')]);
  return doc;
}

describe('ink and image atoms: block IDs', () => {
  it('lists both atom names among the block-ID nodes and walks them in document order', () => {
    expect(BLOCK_ID_NODE_NAMES).toEqual(expect.arrayContaining(['inkBlock', 'image']));
    expect(ids(hybrid())).toEqual(['p1', 'ink1', 'img1', 'p2']);
    expect(atomBlocks(hybrid()).map((a) => a.element.nodeName)).toEqual(['inkBlock', 'image']);
  });

  it('assigns missing IDs to atoms and never touches existing ones', () => {
    const doc = createNoteDoc();
    const bare = new Y.XmlElement('inkBlock');
    const bareImage = new Y.XmlElement('image');
    contentFragment(doc).insert(0, [bare, paragraph('x', 'p1'), bareImage, inkBlockNode('keep')]);
    expect(assignMissingBlockIds(doc, sequentialIds('new'))).toBe(2);
    expect(ids(doc)).toEqual(['new000000', 'p1', 'new000001', 'keep']);
    expect(assignMissingBlockIds(doc)).toBe(0);
  });

  it('repairs a duplicated atom ID with a derived ID and gives the copy its own copy of the strokes', () => {
    const doc = createNoteDoc();
    contentFragment(doc).insert(0, [inkBlockNode('dup'), paragraph('x', 'p1')]);
    addInk(doc, 'dup', [penStroke('s1'), penStroke('s2')]);
    contentFragment(doc).insert(2, [inkBlockNode('dup')]);
    expect(findDuplicateBlockIds(doc).get('dup')).toBe(2);
    const result = repairDuplicateBlockIds(doc);
    expect(result.repaired).toBe(1);
    const [, to] = result.replaced[0]!;
    expect(ids(doc)).toEqual(['dup', 'p1', to]);
    expect(strokeKeys(doc, 'dup')).toEqual(['s1', 's2']);
    expect(strokeKeys(doc, to)).toEqual(['s1', 's2']);
    expect(findDuplicateBlockIds(doc).size).toBe(0);
  });

  it('paste regenerates a colliding atom ID, copies the strokes to the new ID and leaves the source ink alone', () => {
    const doc = hybrid();
    const source = contentFragment(doc).toArray()[1] as Y.XmlElement;
    const pasted = pasteBlock(contentFragment(doc), 4, source, sequentialIds('paste'));
    expect(blockIdOf(pasted)).toBe('paste000000');
    expect(strokeKeys(doc, 'paste000000')).toEqual(['s1', 's2']);
    expect(strokeKeys(doc, 'ink1')).toEqual(['s1', 's2']);
  });

  it('paste into another document keeps a unique ID and brings the strokes along', () => {
    const doc = hybrid();
    const other = createNoteDoc();
    const source = contentFragment(doc).toArray()[2] as Y.XmlElement;
    const pasted = pasteBlock(contentFragment(other), 0, source);
    expect(blockIdOf(pasted)).toBe('img1');
    expect(strokeKeys(other, 'img1')).toEqual(['o1']);
  });

  it('split refuses an atom and merge never joins one into text', () => {
    const doc = hybrid();
    const [p1, ink, , p2] = contentFragment(doc).toArray() as Y.XmlElement[];
    expect(() => splitBlock(ink!, 0)).toThrow();
    expect(() => mergeBlocks(p1!, ink!)).toThrow(/never merged/);
    expect(() => mergeBlocks(ink!, p2!)).toThrow();
  });
});

describe('ink and image atoms: extraction', () => {
  it('produces no passage and no link for an atom, and the text around it is unchanged', () => {
    const extracted = extractFromDoc(hybrid());
    expect(extracted.passages.map((p) => p.blockId)).toEqual(['p1', 'p2']);
    expect(extracted.links).toEqual([]);
  });

  it('an image alt text is not indexed (the passage kinds are a closed set)', () => {
    expect(extractFromDoc(hybrid()).passages.some((p) => p.text.includes('chart'))).toBe(false);
  });
});

describe('ink and image atoms: size', () => {
  it('counts the ink maps in the measured state and exposes the ink bytes', () => {
    const withInk = hybrid();
    const plain = createNoteDoc();
    contentFragment(plain).insert(0, [paragraph('before', 'p1'), inkBlockNode('ink1'), imageNode('img1', SHA, 'a chart'), paragraph('after', 'p2')]);
    const a = measureDoc(withInk);
    const b = measureDoc(plain);
    expect(a.inkStrokes).toBe(3);
    expect(a.inkBytes).toBeGreaterThan(3 * 32);
    expect(b.inkBytes).toBe(0);
    expect(a.stateBytes).toBeGreaterThan(b.stateBytes + 3 * 10);
    expect(measureDocInk(withInk)).toEqual({ strokes: 3, bytes: a.inkBytes });
  });

  it('finds the ink maps of a document that was rebuilt from its state', () => {
    const copy = forkSnapshot(Y.encodeStateAsUpdate(hybrid()));
    expect(inkMapNames(copy).sort()).toEqual(['ink:img1', 'ink:ink1']);
    expect(measureDoc(copy).inkStrokes).toBe(3);
  });
});

describe('ink and image atoms: snapshots', () => {
  it('a forked snapshot carries the ink maps of its blocks', () => {
    const fork = forkSnapshot(Y.encodeStateAsUpdate(hybrid()));
    expect(strokeKeys(fork, 'ink1')).toEqual(['s1', 's2']);
    expect(strokeKeys(fork, 'img1')).toEqual(['o1']);
    expect(inkSidecarsOf(fork).map((s) => s.blockId)).toEqual(['ink1', 'img1']);
  });

  it('copyInkMap re-keys a copy of a map to another block ID', () => {
    const doc = hybrid();
    expect(copyInkMap(doc, 'ink1', doc, 'ink9')).toBe(2);
    expect(strokeKeys(doc, 'ink9')).toEqual(['s1', 's2']);
    doc.getMap<Y.Map<unknown>>('ink:ink9').get('s1')!.set('c', '#00ff00');
    expect(doc.getMap<Y.Map<unknown>>('ink:ink1').get('s1')!.get('c')).toBeUndefined();
  });

  it('a restore brings back the strokes of a restored block and drops those of a removed one', () => {
    const live = hybrid();
    const snapshot = Y.encodeStateAsUpdate(live);
    // later edits: erase a stroke of ink1, delete the image and its overlay, add a new ink block
    live.getMap<Y.Map<unknown>>('ink:ink1').delete('s2');
    const image = contentFragment(live).toArray()[2] as Y.XmlElement;
    deleteBlockWithInk(image);
    contentFragment(live).insert(2, [inkBlockNode('late')]);
    addInk(live, 'late', [penStroke('l1')]);
    const result = restoreAsForwardEdit(live, snapshot);
    expect(result.changed).toBe(true);
    expect(ids(live)).toEqual(['p1', 'ink1', 'img1', 'p2']);
    expect(strokeKeys(live, 'ink1')).toEqual(['s1', 's2']);
    expect(strokeKeys(live, 'img1')).toEqual(['o1']);
    expect(strokeKeys(live, 'late')).toEqual([]);
  });

  it('a batched restore does the same', () => {
    const live = hybrid();
    const snapshot = Y.encodeStateAsUpdate(live);
    live.getMap<Y.Map<unknown>>('ink:ink1').delete('s1');
    // an erased stroke alone is a difference, even though the text of every block is the same
    expect(restoreAsBatchedForwardEdit(live, snapshot).changed).toBe(true);
    expect(strokeKeys(live, 'ink1')).toEqual(['s1', 's2']);
    expect(restoreAsBatchedForwardEdit(live, snapshot).changed).toBe(false);
    live.getMap<Y.Map<unknown>>('ink:ink1').delete('s2');
    contentFragment(live).delete(1, 1);
    const result = restoreAsBatchedForwardEdit(live, snapshot);
    expect(result.changed).toBe(true);
    expect(strokeKeys(live, 'ink1')).toEqual(['s1', 's2']);
  });
});

describe('ink and image atoms: delete and orphan collection', () => {
  it('deleting a block through the helper deletes its strokes map content in the same transaction', () => {
    const doc = hybrid();
    const updates: Uint8Array[] = [];
    doc.on('update', (u: Uint8Array) => updates.push(u));
    deleteBlockWithInk(contentFragment(doc).toArray()[1] as Y.XmlElement);
    expect(updates).toHaveLength(1);
    expect(ids(doc)).toEqual(['p1', 'img1', 'p2']);
    expect(strokeKeys(doc, 'ink1')).toEqual([]);
    expect(strokeKeys(doc, 'img1')).toEqual(['o1']);
  });

  it('lists the maps whose block is gone and clears them; live and empty maps are left alone', () => {
    const doc = hybrid();
    contentFragment(doc).delete(1, 1); // a plain delete, the way an editor removes a node
    doc.getMap('ink:never-had-a-block');
    expect(orphanedInkMaps(doc)).toEqual([{ blockId: 'ink1', mapName: 'ink:ink1', strokes: 2 }]);
    const cleared = collectOrphanedInk(doc);
    expect(cleared.map((c) => c.blockId)).toEqual(['ink1']);
    expect(strokeKeys(doc, 'ink1')).toEqual([]);
    expect(strokeKeys(doc, 'img1')).toEqual(['o1']);
    expect(orphanedInkMaps(doc)).toEqual([]);
    expect(collectOrphanedInk(doc)).toEqual([]);
  });

  it('a concurrent block delete and stroke add resolves to the block deleted, the orphan is collected and both replicas agree', () => {
    const a = hybrid();
    const b = new Y.Doc();
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    contentFragment(a).delete(1, 1);
    addInk(b, 'ink1', [penStroke('late', 50, 50)]);
    sync(a, b);
    expect(ids(a)).toEqual(['p1', 'img1', 'p2']);
    expect(ids(b)).toEqual(['p1', 'img1', 'p2']);
    expect(strokeKeys(a, 'ink1')).toEqual(['late', 's1', 's2']);
    collectOrphanedInk(a);
    sync(a, b);
    expect(strokeKeys(a, 'ink1')).toEqual([]);
    expect(strokeKeys(b, 'ink1')).toEqual([]);
  });

  it('keeps the ID of a node out of the orphan list while the node exists anywhere in the tree', () => {
    const doc = createNoteDoc();
    const quote = new Y.XmlElement('blockquote');
    contentFragment(doc).insert(0, [quote]);
    quote.insert(0, [inkBlockNode('nested')]);
    addInk(doc, 'nested', [penStroke('n1')]);
    expect(orphanedInkMaps(doc)).toEqual([]);
    expect(BLOCK_ID_ATTR).toBe('blockId');
  });
});
