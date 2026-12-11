import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { InkStore, translation } from '@dude-devtools/savesphere-ink';
import type { InkRecognitionRecord } from '@dude-devtools/savesphere';
import { collectBlocks, contentFragment, createNoteDoc, inkMapName, recognitionMapName } from './doc.js';
import { collectOrphanedInk, copyInkMap, deleteBlockWithInk, inkMapNames, orphanedInkMaps } from './ink.js';
import {
  INK_RECOGNITION_ORIGIN,
  clearRecord,
  currentStrokeHash,
  fnv1a64Hex,
  inkStrokeSetHash,
  isRecordStale,
  measureRecognition,
  readRecord,
  recognitionInputOf,
  staleContainers,
  writeRecord,
} from './ink-recognition.js';
import { extractFromDoc, extractPassages } from './extract.js';
import { measureDoc } from './size.js';
import { repairDuplicateBlockIds } from './block-ids.js';
import { addInk, imageNode, inkBlockNode, paragraph, penStroke } from './__fixtures__/note-builder.js';

const SHA = 'b'.repeat(64);

function noteWithInk(): { doc: Y.Doc; store: InkStore } {
  const doc = createNoteDoc();
  contentFragment(doc).insert(0, [paragraph('before', 'p1'), inkBlockNode('ink1'), paragraph('after', 'p2')]);
  const store = addInk(doc, 'ink1', [penStroke('s1'), penStroke('s2', 10, 50)]);
  return { doc, store };
}

function recordFor(doc: Y.Doc, blockId: string, over: Partial<InkRecognitionRecord> = {}): InkRecognitionRecord {
  return {
    lines: [{ text: 'buy oat milk', strokeIds: ['s1'] }, { text: 'call Dana', strokeIds: ['s2'] }],
    engine: 'test-engine',
    engineVersion: '1.2.3',
    language: 'en',
    strokeHash: currentStrokeHash(doc, blockId),
    recognizedAt: 1_700_000_000_000,
    confidence: 0.9,
    source: 'device',
    ...over,
  };
}

describe('fnv1a64Hex', () => {
  const reference = (data: Uint8Array): string => {
    let h = 0xcbf29ce484222325n;
    for (const b of data) h = BigInt.asUintN(64, (h ^ BigInt(b)) * 0x100000001b3n);
    return h.toString(16).padStart(16, '0');
  };

  it('matches the published 64-bit FNV-1a vectors', () => {
    const enc = new TextEncoder();
    expect(fnv1a64Hex(new Uint8Array())).toBe('cbf29ce484222325');
    expect(fnv1a64Hex(enc.encode('a'))).toBe('af63dc4c8601ec8c');
    expect(fnv1a64Hex(enc.encode('foobar'))).toBe('85944171f73967e8');
  });

  it('agrees with a BigInt implementation on random inputs of many lengths', () => {
    let seed = 12345;
    const next = (): number => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 8) & 0xff;
    for (const length of [1, 2, 7, 64, 1000, 5000]) {
      const data = new Uint8Array(length).map(next);
      expect(fnv1a64Hex(data)).toBe(reference(data));
    }
  });
});

describe('inkStrokeSetHash and staleness', () => {
  it('is 16 hex digits, identical for the same strokes in another document and independent of insertion order', () => {
    const { doc } = noteWithInk();
    const hash = currentStrokeHash(doc, 'ink1');
    expect(hash).toMatch(/^[0-9a-f]{16}$/);
    const copy = new Y.Doc();
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
    expect(currentStrokeHash(copy, 'ink1')).toBe(hash);
    const other = createNoteDoc();
    new InkStore(other, { container: 'x' }).addMany([penStroke('s2', 10, 50), penStroke('s1')]);
    expect(inkStrokeSetHash(other.getMap('x'))).toBe(hash);
  });

  it('a record is fresh right after it is written and the container is not stale', () => {
    const { doc } = noteWithInk();
    expect(isRecordStale(doc, 'ink1')).toBe(true); // missing
    expect(writeRecord(doc, 'ink1', recordFor(doc, 'ink1'))).toBe('written');
    expect(isRecordStale(doc, 'ink1')).toBe(false);
    expect(staleContainers(doc)).toEqual([]);
  });

  it('goes stale after a new stroke, an erase and a partial-erase style replacement', () => {
    const { doc, store } = noteWithInk();
    writeRecord(doc, 'ink1', recordFor(doc, 'ink1'));
    store.add(penStroke('s3', 10, 90));
    expect(isRecordStale(doc, 'ink1')).toBe(true);
    writeRecord(doc, 'ink1', recordFor(doc, 'ink1'));
    expect(isRecordStale(doc, 'ink1')).toBe(false);
    store.erase(['s3']);
    expect(isRecordStale(doc, 'ink1')).toBe(true);
    store.add(penStroke('s3', 10, 90)); // the exact stroke is back: the record covers this set again
    expect(isRecordStale(doc, 'ink1')).toBe(false);
    store.erase(['s2']);
    expect(isRecordStale(doc, 'ink1')).toBe(true);
    writeRecord(doc, 'ink1', recordFor(doc, 'ink1'));
    store.partialErase('s1', [penStroke('s1a', 10, 10, 5)]);
    expect(isRecordStale(doc, 'ink1')).toBe(true);
  });

  it('a move (a transform) IS stale, a move that is exactly undone is fresh again, and a recolour is not stale', () => {
    const { doc, store } = noteWithInk();
    writeRecord(doc, 'ink1', recordFor(doc, 'ink1'));
    store.recolour(['s1'], '#ff0000');
    expect(isRecordStale(doc, 'ink1')).toBe(false);
    store.transform(['s1', 's2'], translation(25, 0));
    expect(isRecordStale(doc, 'ink1')).toBe(true);
    store.transform(['s1', 's2'], translation(-25, 0));
    expect(isRecordStale(doc, 'ink1')).toBe(false);
  });

  it('refuses to write a record for strokes that changed while the engine ran (stale-input) and writes nothing', () => {
    const { doc, store } = noteWithInk();
    const mine = recordFor(doc, 'ink1');
    store.add(penStroke('s3', 10, 90));
    let updates = 0;
    doc.on('update', () => updates++);
    expect(writeRecord(doc, 'ink1', mine)).toBe('stale-input');
    expect(updates).toBe(0);
    expect(readRecord(doc, 'ink1')).toBeUndefined();
  });

  it('writes one transaction with the given origin (the recognition origin by default) and keeps no undo step', () => {
    const { doc } = noteWithInk();
    const origins: unknown[] = [];
    doc.on('afterTransaction', (tr: Y.Transaction) => origins.push(tr.origin));
    const undo = new Y.UndoManager(doc.getMap(inkMapName('ink1')), { trackedOrigins: new Set([null, 'local']) });
    writeRecord(doc, 'ink1', recordFor(doc, 'ink1'));
    writeRecord(doc, 'ink1', recordFor(doc, 'ink1'), 'hub-origin');
    expect(origins).toEqual([INK_RECOGNITION_ORIGIN, 'hub-origin']);
    expect(undo.undoStack).toHaveLength(0);
  });

  it('round-trips every field, drops confidence when absent and rejects out-of-bound records', () => {
    const { doc } = noteWithInk();
    const { confidence: _confidence, ...withoutConfidence } = recordFor(doc, 'ink1');
    expect(writeRecord(doc, 'ink1', recordFor(doc, 'ink1', { source: 'hub' }))).toBe('written');
    expect(readRecord(doc, 'ink1')).toEqual(recordFor(doc, 'ink1', { source: 'hub' }));
    expect(writeRecord(doc, 'ink1', withoutConfidence as InkRecognitionRecord)).toBe('written');
    expect(readRecord(doc, 'ink1')?.confidence).toBeUndefined();
    expect(writeRecord(doc, 'ink1', recordFor(doc, 'ink1', { strokeHash: 'nothex' }))).toBe('invalid');
    expect(writeRecord(doc, 'ink1', recordFor(doc, 'ink1', { engine: '' }))).toBe('invalid');
    expect(writeRecord(doc, 'ink1', recordFor(doc, 'ink1', { source: 'cloud' as 'hub' }))).toBe('invalid');
    expect(writeRecord(doc, 'gone', recordFor(doc, 'ink1'))).toBe('no-container');
  });

  it('sanitizes the lines on write: stroke IDs not in the container are dropped and the text is cleaned', () => {
    const { doc } = noteWithInk();
    writeRecord(doc, 'ink1', recordFor(doc, 'ink1', { lines: [{ text: '  hello\tworld \n', strokeIds: ['s1', 'ghost', 's1'] }, { text: '   ', strokeIds: [] }] }));
    expect(readRecord(doc, 'ink1')?.lines).toEqual([{ text: 'hello world', strokeIds: ['s1'] }]);
  });

  it('treats a malformed record written by a replica as no record (the container is stale, nothing throws)', () => {
    const { doc } = noteWithInk();
    const map = doc.getMap(recognitionMapName('ink1'));
    map.set('lines', 'not an array');
    map.set('engine', 'x');
    expect(readRecord(doc, 'ink1')).toBeUndefined();
    expect(isRecordStale(doc, 'ink1')).toBe(true);
    expect(extractPassages(doc).map((p) => p.fieldKind)).not.toContain('ink');
  });

  it('a container whose strokes were all erased is stale only while it still has a record; clearRecord removes it', () => {
    const { doc, store } = noteWithInk();
    writeRecord(doc, 'ink1', recordFor(doc, 'ink1'));
    store.erase(['s1', 's2']);
    expect(isRecordStale(doc, 'ink1')).toBe(true);
    expect(staleContainers(doc).map((c) => [c.blockId, c.strokes])).toEqual([['ink1', 0]]);
    expect(clearRecord(doc, 'ink1')).toBe(true);
    expect(clearRecord(doc, 'ink1')).toBe(false);
    expect(isRecordStale(doc, 'ink1')).toBe(false);
    const empty = createNoteDoc();
    contentFragment(empty).insert(0, [inkBlockNode('e1')]);
    expect(staleContainers(empty)).toEqual([]);
  });

  it('lists ink blocks and image overlays in document order', () => {
    const doc = createNoteDoc();
    contentFragment(doc).insert(0, [inkBlockNode('a'), imageNode('img', SHA), inkBlockNode('c')]);
    addInk(doc, 'a', [penStroke('a1')]);
    addInk(doc, 'img', [penStroke('i1')]);
    writeRecord(doc, 'a', recordFor(doc, 'a'));
    expect(staleContainers(doc).map((c) => [c.blockId, c.kind, c.strokes])).toEqual([['img', 'image-overlay', 1]]);
  });
});

describe('recognitionInputOf', () => {
  it('returns the strokes in drawing order with transforms applied, the area size and the hash of exactly that set', () => {
    const { doc, store } = noteWithInk();
    store.transform(['s2'], translation(100, 5));
    const input = recognitionInputOf(doc, 'ink1')!;
    expect(input.strokeHash).toBe(currentStrokeHash(doc, 'ink1'));
    expect(input.strokes.strokes.map((s) => s.id)).toEqual(['s1', 's2']);
    const s2 = input.strokes.strokes[1]!;
    expect(s2.x[0]).toBeCloseTo(110);
    expect(s2.x.length).toBe(s2.y.length);
    expect(s2.t.length).toBe(s2.pressure.length);
    expect(input.strokes.height).toBe(240);
    expect(input.strokes.width).toBe(800);
    expect(recognitionInputOf(doc, 'ink1', { width: 1200 })!.strokes.width).toBe(1200);
    expect(recognitionInputOf(doc, 'p1')).toBeUndefined();
  });
});

describe('ink passages', () => {
  it('derives one ink passage per container, text = lines joined by a newline, at the container block ID and in document order', () => {
    const { doc } = noteWithInk();
    writeRecord(doc, 'ink1', recordFor(doc, 'ink1'));
    expect(extractFromDoc(doc).passages).toEqual([
      { blockId: 'p1', fieldKind: 'paragraph', text: 'before' },
      { blockId: 'ink1', fieldKind: 'ink', text: 'buy oat milk\ncall Dana' },
      { blockId: 'p2', fieldKind: 'paragraph', text: 'after' },
    ]);
  });

  it('indexes a stale record, an image overlay record, and skips an empty record and a container without one', () => {
    const doc = createNoteDoc();
    contentFragment(doc).insert(0, [inkBlockNode('a'), imageNode('img', SHA, 'alt text'), inkBlockNode('blank')]);
    const a = addInk(doc, 'a', [penStroke('a1')]);
    addInk(doc, 'img', [penStroke('i1')]);
    addInk(doc, 'blank', [penStroke('b1')]);
    writeRecord(doc, 'a', recordFor(doc, 'a', { lines: [{ text: 'stale words', strokeIds: [] }] }));
    writeRecord(doc, 'img', recordFor(doc, 'img', { lines: [{ text: 'arrow here', strokeIds: [] }] }));
    writeRecord(doc, 'blank', recordFor(doc, 'blank', { lines: [] }));
    a.add(penStroke('a2', 10, 60)); // makes the record of `a` stale
    expect(isRecordStale(doc, 'a')).toBe(true);
    expect(extractPassages(doc)).toEqual([
      { blockId: 'a', fieldKind: 'ink', text: 'stale words' },
      { blockId: 'img', fieldKind: 'ink', text: 'arrow here' },
    ]);
  });

  it('the kind is part of the closed kind lists of both packages (they must stay equal)', async () => {
    const portable = await import('@dude-devtools/savesphere');
    const { PASSAGE_FIELD_KINDS } = await import('./extract.js');
    expect([...portable.PASSAGE_FIELD_KINDS]).toEqual([...PASSAGE_FIELD_KINDS]);
    expect(PASSAGE_FIELD_KINDS).toContain('ink');
  });
});

describe('records follow their block', () => {
  it('deleteBlockWithInk deletes the record in the same transaction', () => {
    const { doc } = noteWithInk();
    writeRecord(doc, 'ink1', recordFor(doc, 'ink1'));
    const block = collectBlocks(contentFragment(doc)).find((b) => b.element.getAttribute('blockId') === 'ink1')!.element;
    let transactions = 0;
    doc.on('afterTransaction', () => transactions++);
    deleteBlockWithInk(block);
    expect(transactions).toBe(1);
    expect(doc.getMap(inkMapName('ink1')).size).toBe(0);
    expect(doc.getMap(recognitionMapName('ink1')).size).toBe(0);
  });

  it('collects the record of a block deleted in the text, also when no strokes are left', () => {
    const { doc } = noteWithInk();
    writeRecord(doc, 'ink1', recordFor(doc, 'ink1'));
    contentFragment(doc).delete(1, 1);
    expect(orphanedInkMaps(doc)).toEqual([{ blockId: 'ink1', mapName: 'ink:ink1', strokes: 2 }]);
    expect(collectOrphanedInk(doc)).toHaveLength(1);
    expect(doc.getMap(recognitionMapName('ink1')).size).toBe(0);

    const recordOnly = createNoteDoc();
    contentFragment(recordOnly).insert(0, [inkBlockNode('k')]);
    addInk(recordOnly, 'k', [penStroke('k1')]);
    writeRecord(recordOnly, 'k', recordFor(recordOnly, 'k'));
    recordOnly.getMap(inkMapName('k')).clear();
    contentFragment(recordOnly).delete(0, 1);
    expect(orphanedInkMaps(recordOnly)).toEqual([{ blockId: 'k', mapName: 'ink:k', strokes: 0 }]);
    expect(collectOrphanedInk(recordOnly)).toHaveLength(1);
    expect(measureRecognition(recordOnly)).toEqual({ records: 0, bytes: 0 });
    expect(collectOrphanedInk(recordOnly)).toEqual([]);
  });

  it('clone-on-repair gives the copy its own, still fresh, record and the maps are never mistaken for stroke maps', () => {
    const doc = createNoteDoc();
    contentFragment(doc).insert(0, [inkBlockNode('dup')]);
    addInk(doc, 'dup', [penStroke('s1')]);
    writeRecord(doc, 'dup', recordFor(doc, 'dup'));
    contentFragment(doc).insert(1, [inkBlockNode('dup')]);
    const [, to] = repairDuplicateBlockIds(doc).replaced[0]!;
    expect(isRecordStale(doc, to)).toBe(false);
    expect(readRecord(doc, to)?.lines[0]?.text).toBe('buy oat milk');
    expect(inkMapNames(doc).sort()).toEqual([inkMapName('dup'), inkMapName(to)].sort());
  });

  it('copyInkMap carries the record between documents and clears a target record when the source has none', () => {
    const { doc } = noteWithInk();
    writeRecord(doc, 'ink1', recordFor(doc, 'ink1'));
    const target = createNoteDoc();
    contentFragment(target).insert(0, [inkBlockNode('t1')]);
    expect(copyInkMap(doc, 'ink1', target, 't1')).toBe(2);
    expect(isRecordStale(target, 't1')).toBe(false);
    const empty = createNoteDoc();
    copyInkMap(empty, 'nothing', target, 't1');
    expect(readRecord(target, 't1')).toBeUndefined();
  });
});

describe('size accounting', () => {
  it('counts records and their bytes, inside the state size', () => {
    const { doc } = noteWithInk();
    const before = measureDoc(doc);
    expect(before.recognitionRecords).toBe(0);
    writeRecord(doc, 'ink1', recordFor(doc, 'ink1'));
    const after = measureDoc(doc);
    expect(after.recognitionRecords).toBe(1);
    expect(after.recognitionBytes).toBeGreaterThan(80);
    expect(after.stateBytes).toBeGreaterThan(before.stateBytes);
    expect(after.inkBytes).toBe(before.inkBytes);
  });
});
