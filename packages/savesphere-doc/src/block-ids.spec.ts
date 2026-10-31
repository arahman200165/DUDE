import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { BLOCK_ID_ATTR, blockIdOf, collectBlocks, contentFragment, createNoteDoc, isElement, isText, plainTextOf } from './doc.js';
import { assignMissingBlockIds, deriveBlockId, findDuplicateBlockIds, mergeBlocks, pasteBlock, repairDuplicateBlockIds, splitBlock } from './block-ids.js';
import { makeWords, paragraph, prng, replicate, sequentialIds, sync } from './__fixtures__/note-builder.js';

function seeded(count: number, seed = 7): { doc: Y.Doc; ids: string[] } {
  const doc = createNoteDoc();
  const random = prng(seed);
  const nextId = sequentialIds('base');
  const ids: string[] = [];
  doc.transact(() => {
    const blocks = Array.from({ length: count }, () => {
      const id = nextId();
      ids.push(id);
      return paragraph(makeWords(14, random), id);
    });
    contentFragment(doc).insert(0, blocks);
  });
  return { doc, ids };
}

const idList = (doc: Y.Doc): string[] => collectBlocks(contentFragment(doc)).map(b => blockIdOf(b.element) ?? '');
const paragraphsOf = (doc: Y.Doc): Y.XmlElement[] => contentFragment(doc).toArray().filter(isElement);
const stateEqual = (a: Y.Doc, b: Y.Doc): boolean => contentFragment(a).toString() === contentFragment(b).toString();

describe('block-ID rules', () => {
  it('assigns IDs to ID-less blocks and never changes existing ones', () => {
    const doc = createNoteDoc();
    const bare = new Y.XmlElement('paragraph');
    bare.insert(0, [new Y.XmlText('no id yet')]);
    contentFragment(doc).insert(0, [bare, paragraph('keeps', 'keep-1')]);
    expect(assignMissingBlockIds(doc, sequentialIds('new'))).toBe(1);
    expect(idList(doc)).toEqual(['new000000', 'keep-1']);
    expect(assignMissingBlockIds(doc)).toBe(0);
  });

  it('split: the first half keeps the ID, the second half is new; merge keeps the first ID', () => {
    const { doc, ids } = seeded(3);
    const [first] = paragraphsOf(doc);
    const before = plainTextOf(first.get(0) as Y.XmlText);
    const second = splitBlock(first, 5, sequentialIds('split'));
    expect(blockIdOf(first)).toBe(ids[0]);
    expect(blockIdOf(second)).toBe('split000000');
    expect(plainTextOf(first.get(0) as Y.XmlText) + plainTextOf(second.get(0) as Y.XmlText)).toBe(before);
    mergeBlocks(first, second);
    expect(plainTextOf(first.get(0) as Y.XmlText)).toBe(before);
    expect(idList(doc)).toEqual(ids);
  });

  it('paste regenerates a colliding ID and keeps a unique one', () => {
    const { doc, ids } = seeded(2);
    const source = paragraphsOf(doc)[0];
    const pasted = pasteBlock(contentFragment(doc), 1, source, sequentialIds('paste'));
    expect(blockIdOf(pasted)).toBe('paste000000');
    const other = createNoteDoc();
    const fresh = pasteBlock(contentFragment(other), 0, source);
    expect(blockIdOf(fresh)).toBe(ids[0]);
    expect(findDuplicateBlockIds(doc).size).toBe(0);
  });

  it('derives IDs deterministically from the old ID and the order index', () => {
    expect(deriveBlockId('abc', 4)).toBe(deriveBlockId('abc', 4));
    expect(deriveBlockId('abc', 4)).not.toBe(deriveBlockId('abc', 5));
    expect(deriveBlockId('abc', 4)).not.toBe(deriveBlockId('abd', 4));
  });
});

describe('two replicas under concurrent edit, split and merge (spike 861 criterion a)', () => {
  it('converges with no block-ID loss, and edits do not duplicate IDs', () => {
    const { doc: a, ids } = seeded(24);
    const b = replicate(a);
    const pa = paragraphsOf(a);
    const pb = paragraphsOf(b);
    // Replica A: edit p3, split p5, merge p8+p9 (consumes p9's ID).
    (pa[3].get(0) as Y.XmlText).insert(2, ' [edit A] ');
    const splitA = splitBlock(pa[5], 10, sequentialIds('sa'));
    mergeBlocks(pa[8], pa[9]);
    // Replica B: edit p3 elsewhere, split p5 at another offset, merge p12+p13, paste a copy, delete p20.
    (pb[3].get(0) as Y.XmlText).insert(40, ' [edit B] ');
    const splitB = splitBlock(pb[5], 30, sequentialIds('sb'));
    mergeBlocks(pb[12], pb[13]);
    pasteBlock(contentFragment(b), 2, pb[0], sequentialIds('pb'));
    contentFragment(b).delete(contentFragment(b).toArray().indexOf(pb[20]), 1);
    sync(a, b);
    expect(stateEqual(a, b)).toBe(true);
    expect(idList(a)).toEqual(idList(b));
    const finalIds = new Set(idList(a));
    const consumed = new Set([ids[9], ids[13], ids[20]]);
    for (const id of ids) if (!consumed.has(id)) expect(finalIds.has(id)).toBe(true);
    expect(finalIds.has(blockIdOf(splitA)!)).toBe(true);
    expect(finalIds.has(blockIdOf(splitB)!)).toBe(true);
    expect(findDuplicateBlockIds(a).size).toBe(0);
    expect(idList(a).every(id => id.length > 0)).toBe(true);
  });

  it('concurrent split and merge of the same boundary converges and keeps the first block ID', () => {
    const { doc: a, ids } = seeded(6);
    const b = replicate(a);
    splitBlock(paragraphsOf(a)[2], 6, sequentialIds('sx'));
    mergeBlocks(paragraphsOf(b)[2], paragraphsOf(b)[3]);
    sync(a, b);
    expect(stateEqual(a, b)).toBe(true);
    expect(idList(a)).toEqual(idList(b));
    expect(idList(a)).toContain(ids[2]);
    expect(findDuplicateBlockIds(a).size).toBe(0);
  });

  it('records the Yjs limit: overlapping concurrent merges lose the text merged into a deleted block, but never an ID', () => {
    const { doc: a, ids } = seeded(8);
    const b = replicate(a);
    const lostText = plainTextOf(paragraphsOf(b)[5].get(0) as Y.XmlText);
    mergeBlocks(paragraphsOf(a)[3], paragraphsOf(a)[4]); // A: p4 into p3 (deletes p4)
    mergeBlocks(paragraphsOf(b)[4], paragraphsOf(b)[5]); // B: p5 into p4 (p4's text now holds p5's)
    sync(a, b);
    expect(stateEqual(a, b)).toBe(true);
    const text = contentFragment(a).toString();
    // p5's own element was deleted by B and p4 (which received its text) was deleted by A.
    console.log(`[861] overlapping merge: merged-into text survives = ${text.includes(lostText)}`);
    expect(idList(a)).toEqual(idList(b));
    expect(new Set(idList(a)).has(ids[3])).toBe(true);
  });
});

describe('duplicate repair (spike 861 criterion a)', () => {
  function duplicatedPair(): { a: Y.Doc; b: Y.Doc; ids: string[] } {
    const { doc: a, ids } = seeded(16);
    const b = replicate(a);
    // Both replicas paste the same block with the ID kept (a client without the regenerate rule, or a copy from another note).
    const copy = (doc: Y.Doc, at: number): void => {
      const source = paragraphsOf(doc)[1];
      contentFragment(doc).insert(at, [source.clone()]);
    };
    copy(a, 4);
    copy(b, 11);
    sync(a, b);
    return { a, b, ids };
  }

  it('duplicates are bounded by the number of concurrent copies', () => {
    const { a } = duplicatedPair();
    const duplicates = findDuplicateBlockIds(a);
    const surplus = [...duplicates.values()].reduce((sum, n) => sum + n - 1, 0);
    console.log(`[861] duplicate IDs after 2 concurrent copies: ${surplus}`);
    expect(surplus).toBe(2);
  });

  it('repairs on both replicas independently, converges to identical IDs, and is idempotent', () => {
    const { a, b, ids } = duplicatedPair();
    const ra = repairDuplicateBlockIds(a);
    const rb = repairDuplicateBlockIds(b);
    expect(ra.repaired).toBe(2);
    expect(ra.replaced).toEqual(rb.replaced);
    expect(idList(a)).toEqual(idList(b));
    sync(a, b);
    expect(idList(a)).toEqual(idList(b));
    expect(findDuplicateBlockIds(a).size).toBe(0);
    expect(repairDuplicateBlockIds(a).repaired).toBe(0);
    expect(repairDuplicateBlockIds(b).repaired).toBe(0);
    // The block that was first in document order kept the original ID, and no original ID is gone.
    for (const id of ids) expect(idList(a)).toContain(id);
  });

  it('repair runs in a local-origin transaction that does not touch text', () => {
    const { a } = duplicatedPair();
    const origins: unknown[] = [];
    a.on('afterTransaction', (tr: Y.Transaction) => origins.push(tr.origin));
    const before = contentFragment(a).toArray().map(n => (isElement(n) && isText(n.get(0)) ? plainTextOf(n.get(0) as Y.XmlText) : ''));
    repairDuplicateBlockIds(a);
    const after = contentFragment(a).toArray().map(n => (isElement(n) && isText(n.get(0)) ? plainTextOf(n.get(0) as Y.XmlText) : ''));
    expect(after).toEqual(before);
    expect(origins).toEqual(['savesphere:repair-block-ids']);
  });

  it('both replicas repairing offline, then editing concurrently, still converge to unique IDs', () => {
    const { a, b } = duplicatedPair();
    repairDuplicateBlockIds(a);
    repairDuplicateBlockIds(b);
    (paragraphsOf(a)[7].get(0) as Y.XmlText).insert(0, 'A ');
    splitBlock(paragraphsOf(b)[9], 4, sequentialIds('after'));
    sync(a, b);
    expect(idList(a)).toEqual(idList(b));
    expect(findDuplicateBlockIds(a).size).toBe(0);
  });

  it('fuzz: 60 seeded rounds of concurrent split/merge/edit/paste/ID-keeping clones converge, repair to unique IDs and lose no surviving ID', () => {
    let totalDuplicates = 0;
    let maxDuplicates = 0;
    for (let round = 0; round < 60; round++) {
      const random = prng(1000 + round);
      const { doc: a, ids } = seeded(30, round + 1);
      const b = replicate(a);
      const consumed = new Set<string>();
      let counter = 0;
      const makeId = (): string => `f${round}-${counter++}`;
      const operate = (doc: Y.Doc): void => {
        for (let i = 0; i < 8; i++) {
          const blocks = paragraphsOf(doc);
          if (blocks.length < 4) return;
          const pick = blocks[Math.floor(random() * blocks.length)];
          const roll = random();
          const text = pick.get(0);
          if (roll < 0.25 && isText(text)) (text as Y.XmlText).insert(Math.floor(random() * (plainTextOf(text as Y.XmlText).length + 1)), 'x');
          else if (roll < 0.45 && isText(text)) splitBlock(pick, Math.floor(random() * 20), makeId);
          else if (roll < 0.6) {
            const index = blocks.indexOf(pick);
            const next = blocks[index + 1];
            if (next && isText(text) && isText(next.get(0)) && next.parent === pick.parent) {
              consumed.add(blockIdOf(next) ?? '');
              mergeBlocks(pick, next);
            }
          } else if (roll < 0.75) pasteBlock(contentFragment(doc), Math.floor(random() * blocks.length), pick, makeId);
          else if (roll < 0.9) contentFragment(doc).insert(Math.floor(random() * blocks.length), [pick.clone()]);
          else {
            consumed.add(blockIdOf(pick) ?? '');
            contentFragment(doc).delete(blocks.indexOf(pick), 1);
          }
        }
      };
      operate(a);
      operate(b);
      sync(a, b);
      expect(stateEqual(a, b)).toBe(true);
      const surplus = [...findDuplicateBlockIds(a).values()].reduce((sum, n) => sum + n - 1, 0);
      totalDuplicates += surplus;
      maxDuplicates = Math.max(maxDuplicates, surplus);
      repairDuplicateBlockIds(a);
      repairDuplicateBlockIds(b);
      expect(idList(a)).toEqual(idList(b));
      sync(a, b);
      expect(idList(a)).toEqual(idList(b));
      expect(findDuplicateBlockIds(a).size).toBe(0);
      expect(idList(a).every(id => id.length > 0)).toBe(true);
      const survivors = new Set(idList(a));
      for (const id of ids) {
        if (consumed.has(id)) continue;
        // An ID that sat on a block removed by a *different* concurrent op is the only way to lose one; the first
        // occurrence of an ID keeps it through repair, so a surviving original ID must still be present.
        expect(survivors.has(id)).toBe(true);
      }
    }
    console.log(`[861] fuzz 60 rounds: duplicate IDs before repair total=${totalDuplicates} max/round=${maxDuplicates}; all repaired to identical unique IDs`);
  });
});

describe('block ID attribute', () => {
  it('uses the blockId attribute name the editor writes', () => {
    expect(BLOCK_ID_ATTR).toBe('blockId');
  });
});
