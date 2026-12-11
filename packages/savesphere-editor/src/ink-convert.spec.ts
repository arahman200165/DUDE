import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { BLOCK_ID_ATTR, IMAGE_NODE_NAME, INK_BLOCK_NODE_NAME, collectBlocks, contentFragment, createNoteDoc, currentStrokeHash, inkMapName, plainTextOf, readRecord, writeRecord } from '@dude-devtools/savesphere-doc';
import { InkStore, type PlacedStroke } from '@dude-devtools/savesphere-ink';
import { convertInkSelectionToText, planConvertToText } from './ink-convert.js';

const ORIGIN = { kind: 'test-ink-local' };

function stroke(id: string, y = 10): PlacedStroke {
  const points = Array.from({ length: 6 }, (_, i) => ({ x: 10 + i * 6, y: y + i, t: i * 8, pressure: 0.5, tilt: 0.7, orientation: 3.9 }));
  return { id, tool: 'pen', brush: 'pressure-pen', size: 2.4, color: 'auto', startTime: 1000, points };
}

function element(name: string, blockId: string, text?: string): Y.XmlElement {
  const el = new Y.XmlElement(name);
  el.setAttribute(BLOCK_ID_ATTR, blockId);
  if (text !== undefined) {
    const t = new Y.XmlText();
    el.insert(0, [t]);
    t.insert(0, text);
  }
  return el;
}

/** A note of `intro`, an ink container (`inkBlock` or `image`) with strokes s1..sN and a trailing paragraph. */
function rig(kind: 'inkBlock' | 'image' = 'inkBlock', strokes = ['s1', 's2', 's3']) {
  const doc = createNoteDoc();
  const fragment = contentFragment(doc);
  fragment.insert(0, [element('paragraph', 'pIntro', 'Intro'), element(kind === 'inkBlock' ? INK_BLOCK_NODE_NAME : IMAGE_NODE_NAME, 'ink1'), element('paragraph', 'pOutro', 'Outro')]);
  const store = new InkStore(doc, { container: inkMapName('ink1'), origin: ORIGIN });
  store.addMany(strokes.map((id, i) => stroke(id, 10 + i * 30)));
  const undo = new Y.UndoManager(store.map, { trackedOrigins: new Set<unknown>([ORIGIN]), captureTimeout: 1e12 });
  const record = (lines: Array<{ text: string; strokeIds?: string[] }>): void => {
    const result = writeRecord(doc, 'ink1', { lines, engine: 'test', engineVersion: '1', language: 'en', strokeHash: currentStrokeHash(doc, 'ink1'), recognizedAt: 5, source: 'device' });
    expect(result).toBe('written');
  };
  const names = (): string[] => [...fragment.toArray()].map((n) => (n as Y.XmlElement).nodeName);
  const texts = (): string[] => [...fragment.toArray()].map((n) => ((n as Y.XmlElement).get(0) instanceof Y.XmlText ? plainTextOf((n as Y.XmlElement).get(0) as Y.XmlText) : ''));
  return { doc, fragment, store, undo, record, names, texts };
}

describe('planConvertToText', () => {
  it('explains an unknown block and an empty selection', () => {
    const r = rig();
    expect(planConvertToText(r.doc, null, ['s1'])).toMatchObject({ available: false, reason: 'no-block' });
    expect(planConvertToText(r.doc, 'nope', ['s1'])).toMatchObject({ available: false, reason: 'no-block' });
    expect(planConvertToText(null, 'ink1', ['s1'])).toMatchObject({ available: false, reason: 'no-block' });
    expect(planConvertToText(r.doc, 'ink1', [])).toMatchObject({ available: false, reason: 'no-selection' });
    expect(planConvertToText(r.doc, 'ink1', ['ghost'])).toMatchObject({ available: false, reason: 'no-selection' });
  });

  it('has a reason per engine state while no record covers the selection, and only a ready engine can be waited for', () => {
    const r = rig();
    const ready = planConvertToText(r.doc, 'ink1', ['s1'], 'ready');
    expect(ready).toMatchObject({ available: false, reason: 'not-recognized', waitable: true });
    expect(ready.message).toContain('Recognition has not run yet');
    expect(planConvertToText(r.doc, 'ink1', ['s1'], 'needs-consent')).toMatchObject({ waitable: false, message: expect.stringContaining('consent') });
    expect(planConvertToText(r.doc, 'ink1', ['s1'], 'downloading')).toMatchObject({ waitable: false, message: expect.stringContaining('downloading') });
    expect(planConvertToText(r.doc, 'ink1', ['s1'], 'none').message).toBe('No recognizer available on this device. Your Hub will recognize it.');
    expect(planConvertToText(r.doc, 'ink1', ['s1'], 'unavailable').waitable).toBe(false);
  });

  it('uses every line that holds a selected stroke, whole and in line order, and ignores the others', () => {
    const r = rig('inkBlock', ['s1', 's2', 's3', 's4']);
    r.record([
      { text: ' first   line ', strokeIds: ['s1', 's2'] },
      { text: 'second', strokeIds: ['s3'] },
      { text: 'third', strokeIds: ['s4'] },
    ]);
    const plan = planConvertToText(r.doc, 'ink1', ['s4', 's2']);
    expect(plan).toMatchObject({ available: true, reason: null, text: 'first line third', lineIndexes: [0, 2], strokeIds: ['s4', 's2'] });
  });

  it('needs every selected stroke covered: a stroke drawn or cut after the recognition is not', () => {
    const r = rig();
    r.record([{ text: 'hello', strokeIds: ['s1', 's2'] }]);
    expect(planConvertToText(r.doc, 'ink1', ['s1', 's2']).available).toBe(true);
    expect(planConvertToText(r.doc, 'ink1', ['s1', 's3'])).toMatchObject({ available: false, reason: 'not-recognized', waitable: true });
    // A partial-erase piece is a new stroke with a new ID: not covered until the record is rewritten.
    const [piece] = r.store.partialErase('s1', [stroke('piece', 12)]);
    expect(piece).toBeDefined();
    expect(planConvertToText(r.doc, 'ink1', ['s2', piece!])).toMatchObject({ available: false, reason: 'not-recognized' });
  });

  it('keeps working on a stale record for strokes it still covers (a move changes the hash, not the words)', () => {
    const r = rig();
    r.record([{ text: 'hello', strokeIds: ['s1', 's2'] }]);
    r.store.add(stroke('s9', 200));
    expect(readRecord(r.doc, 'ink1')!.strokeHash).not.toBe(currentStrokeHash(r.doc, 'ink1'));
    expect(planConvertToText(r.doc, 'ink1', ['s1'])).toMatchObject({ available: true, text: 'hello' });
  });

  it('treats a blank recognized line like no text (the record sanitizer drops it), so the strokes stay uncovered', () => {
    const r = rig();
    r.record([{ text: '   ', strokeIds: ['s1'] }]);
    expect(planConvertToText(r.doc, 'ink1', ['s1'])).toMatchObject({ available: false, reason: 'not-recognized' });
  });
});

describe('convertInkSelectionToText', () => {
  it('inserts a paragraph with its block ID after the ink block, deletes the strokes, and one undo restores both', () => {
    const r = rig();
    r.record([{ text: 'hello world', strokeIds: ['s1', 's2'] }, { text: 'other', strokeIds: ['s3'] }]);
    r.undo.stopCapturing();
    const result = convertInkSelectionToText(r.doc, 'ink1', ['s1', 's2'], { origin: ORIGIN, undoManager: r.undo, makeId: () => 'pNew' });
    r.undo.stopCapturing();
    expect(result).toEqual({ ok: true, blockId: 'ink1', paragraphId: 'pNew', text: 'hello world', deleted: 2 });
    expect(r.names()).toEqual(['paragraph', INK_BLOCK_NODE_NAME, 'paragraph', 'paragraph']);
    expect(r.texts()).toEqual(['Intro', '', 'hello world', 'Outro']);
    const created = collectBlocks(r.fragment).find((b) => b.element.getAttribute(BLOCK_ID_ATTR) === 'pNew');
    expect(created?.index).toBe(2);
    expect([...r.store.ids()].sort()).toEqual(['s3']);

    expect(r.undo.undoStack).toHaveLength(1);
    expect(r.undo.undo()).not.toBeNull();
    expect(r.names()).toEqual(['paragraph', INK_BLOCK_NODE_NAME, 'paragraph']);
    expect([...r.store.ids()].sort()).toEqual(['s1', 's2', 's3']);
    // Undo restored strokes the untouched record still describes: still fresh, so convert is available again.
    expect(readRecord(r.doc, 'ink1')!.strokeHash).toBe(currentStrokeHash(r.doc, 'ink1'));
    expect(planConvertToText(r.doc, 'ink1', ['s1', 's2']).available).toBe(true);

    expect(r.undo.redo()).not.toBeNull();
    expect(r.texts()).toEqual(['Intro', '', 'hello world', 'Outro']);
    expect([...r.store.ids()]).toEqual(['s3']);
  });

  it('puts the paragraph after the image node for ink over an image', () => {
    const r = rig('image');
    r.record([{ text: 'caption me', strokeIds: ['s1', 's2', 's3'] }]);
    const result = convertInkSelectionToText(r.doc, 'ink1', ['s1', 's2', 's3'], { origin: ORIGIN, undoManager: r.undo });
    expect(result.ok).toBe(true);
    expect(r.names()).toEqual(['paragraph', IMAGE_NODE_NAME, 'paragraph', 'paragraph']);
    expect(r.texts()[2]).toBe('caption me');
    expect(r.store.size).toBe(0);
    r.undo.undo();
    expect(r.names()).toEqual(['paragraph', IMAGE_NODE_NAME, 'paragraph']);
    expect(r.store.size).toBe(3);
  });

  it('writes nothing when it is unavailable, and says why', () => {
    const r = rig();
    const before = Y.encodeStateAsUpdate(r.doc);
    const result = convertInkSelectionToText(r.doc, 'ink1', ['s1'], { origin: ORIGIN, undoManager: r.undo, engine: 'none' });
    expect(result).toMatchObject({ ok: false, reason: 'not-recognized', message: expect.stringContaining('Hub') });
    expect(convertInkSelectionToText(r.doc, 'ink1', [], { origin: ORIGIN })).toMatchObject({ ok: false, reason: 'no-selection' });
    expect(Y.encodeStateAsUpdate(r.doc)).toEqual(before);
    expect(r.undo.undoStack).toHaveLength(0);
  });

  it('never reuses an existing block ID and inserts the text as plain text', () => {
    const r = rig();
    r.record([{ text: '<b>bold</b> & more', strokeIds: ['s1'] }]);
    const ids = ['pIntro', 'ink1', 'fresh'];
    const result = convertInkSelectionToText(r.doc, 'ink1', ['s1'], { origin: ORIGIN, makeId: () => ids.shift()! });
    expect(result).toMatchObject({ ok: true, paragraphId: 'fresh' });
    expect(r.texts()[2]).toBe('<b>bold</b> & more');
  });
});
