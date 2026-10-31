import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { blockIdOf, collectBlocks, contentFragment, isElement, isText, plainTextOf } from './doc.js';
import { restoreAsForwardEdit, forkSnapshot } from './snapshot.js';
import { splitBlock } from './block-ids.js';
import { buildNote, replicate, sequentialIds } from './__fixtures__/note-builder.js';

const ids = (doc: Y.Doc): string[] => collectBlocks(contentFragment(doc)).map(b => blockIdOf(b.element) ?? '');
const texts = (doc: Y.Doc): string[] => collectBlocks(contentFragment(doc)).map(b => (isText(b.element.get(0)) ? plainTextOf(b.element.get(0) as Y.XmlText) : ''));

describe('snapshot fork and restore as a forward edit (spike 861 criterion e)', () => {
  it('forks a snapshot into an independent document', () => {
    const { doc } = buildNote({ words: 800 });
    const fork = forkSnapshot(Y.encodeStateAsUpdate(doc));
    expect(ids(fork)).toEqual(ids(doc));
    (contentFragment(fork).get(1) as Y.XmlElement).setAttribute('blockId', 'changed');
    expect(ids(doc)).not.toContain('changed');
  });

  it('restores an older version, preserves block IDs, and yields a forward update that replicas apply', () => {
    const { doc } = buildNote({ words: 3000, seed: 5 });
    const snapshot = Y.encodeStateAsUpdate(doc);
    const originalIds = ids(doc);
    const originalTexts = texts(doc);
    const replica = replicate(doc);
    // Later edits: change text, split a block, delete a block.
    const blocks = contentFragment(doc).toArray().filter(isElement);
    (blocks[4].get(0) as Y.XmlText).insert(0, 'LATER EDIT ');
    splitBlock(blocks[6], 12, sequentialIds('later'));
    contentFragment(doc).delete(contentFragment(doc).toArray().indexOf(blocks[10]), 1);
    Y.applyUpdate(replica, Y.encodeStateAsUpdate(doc, Y.encodeStateVector(replica)));
    const stateBefore = Y.encodeStateAsUpdate(doc).byteLength;

    const result = restoreAsForwardEdit(doc, snapshot);
    expect(result.changed).toBe(true);
    expect(result.update).not.toBeNull();
    expect(ids(doc)).toEqual(originalIds);
    expect(texts(doc)).toEqual(originalTexts);
    // Forward only: the document grew (tombstones and clones), it was not rewound.
    expect(Y.encodeStateAsUpdate(doc).byteLength).toBeGreaterThanOrEqual(stateBefore);
    // The update is small relative to the whole note, and a replica applying it reaches the same content.
    expect(result.update!.byteLength).toBeLessThan(Y.encodeStateAsUpdate(doc).byteLength);
    Y.applyUpdate(replica, result.update!);
    expect(ids(replica)).toEqual(originalIds);
    expect(texts(replica)).toEqual(originalTexts);
    console.log(`[861] restore: ${result.removed} removed, ${result.inserted} inserted, kept ${result.kept.leading}+${result.kept.trailing} untouched; forward update ${result.update!.byteLength} B of ${Y.encodeStateAsUpdate(doc).byteLength} B state`);
  });

  it('a restore to the current state changes nothing', () => {
    const { doc } = buildNote({ words: 500 });
    const result = restoreAsForwardEdit(doc, Y.encodeStateAsUpdate(doc));
    expect(result).toMatchObject({ changed: false, update: null });
  });

  it('merges with a concurrent edit made elsewhere instead of discarding it', () => {
    const { doc } = buildNote({ words: 1500, seed: 9 });
    const snapshot = Y.encodeStateAsUpdate(doc);
    const other = replicate(doc);
    const mine = contentFragment(doc).toArray().filter(isElement);
    (mine[3].get(0) as Y.XmlText).insert(0, 'MINE ');
    // Another replica edits a block near the end concurrently with the restore.
    const theirs = contentFragment(other).toArray().filter(isElement);
    (theirs[theirs.length - 2].get(0) as Y.XmlText).insert(0, 'THEIRS ');
    const result = restoreAsForwardEdit(doc, snapshot);
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(other, Y.encodeStateVector(doc)));
    Y.applyUpdate(other, Y.encodeStateAsUpdate(doc, Y.encodeStateVector(other)));
    expect(result.changed).toBe(true);
    expect(texts(doc)).toEqual(texts(other));
    expect(texts(doc).join('\n')).not.toContain('MINE ');
    expect(ids(doc)).toEqual(ids(other));
  });
});
