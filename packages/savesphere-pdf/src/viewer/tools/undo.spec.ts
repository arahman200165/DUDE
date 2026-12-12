import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { AnnotationLayer } from '../../layer.js';
import { anchorOf, idSource, penStroke } from '../../__fixtures__/annotations.js';
import { ANNOTATION_LOCAL_ORIGIN, createAnnotationUndo } from './undo.js';

const INK_ORIGIN = { name: 'ink' };

function pair() {
  const docA = new Y.Doc();
  const docB = new Y.Doc();
  docA.clientID = 1;
  docB.clientID = 2;
  const link = (from: Y.Doc, to: Y.Doc): void => {
    from.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin !== 'remote') Y.applyUpdate(to, update, 'remote');
    });
  };
  link(docA, docB);
  link(docB, docA);
  return { docA, docB };
}

describe('undo and redo over a merge', () => {
  it('undoes only this replica local work (annotation and ink), never the other replica', () => {
    const { docA, docB } = pair();
    const mine = new AnnotationLayer(docA, { origin: ANNOTATION_LOCAL_ORIGIN, newId: idSource('a') });
    const mineInk = new AnnotationLayer(docA, { origin: INK_ORIGIN, newId: idSource('i') });
    const theirs = new AnnotationLayer(docB, { origin: { name: 'other' }, newId: idSource('b') });
    const undo = createAnnotationUndo(docA, [ANNOTATION_LOCAL_ORIGIN, INK_ORIGIN]);

    const note = mine.addComment({ pageIndex: 0, target: { point: [10, 10] }, text: 'mine', createdAt: 1 });
    undo.stopCapturing();
    mineInk.pageInk(0).add(penStroke('s1'));
    undo.stopCapturing();
    const other = theirs.addMarkup({ kind: 'highlight', anchor: anchorOf(0), color: '#ffe600', createdAt: 2 });
    expect(mine.get(0, other)).toBeDefined();

    expect(mineInk.pageInk(0).strokes()).toHaveLength(1);
    undo.undo();
    expect(mineInk.pageInk(0).strokes()).toHaveLength(0);
    undo.undo();
    expect(mine.get(0, note)).toBeUndefined();
    // The other replica's annotation survives both undos, and a third undo has nothing of mine left to take.
    expect(mine.get(0, other)).toBeDefined();
    expect(undo.canUndo()).toBe(false);

    undo.redo();
    undo.redo();
    expect(mine.get(0, note)).toBeDefined();
    expect(mineInk.pageInk(0).strokes()).toHaveLength(1);
    expect(theirs.get(0, note)).toBeDefined();
  });

  it('does not bring back a note the other replica deleted meanwhile (delete wins)', () => {
    const { docA, docB } = pair();
    const mine = new AnnotationLayer(docA, { origin: ANNOTATION_LOCAL_ORIGIN, newId: idSource('a') });
    const theirs = new AnnotationLayer(docB, { origin: { name: 'other' } });
    const undo = createAnnotationUndo(docA);
    const id = mine.addTextBox({ pageIndex: 0, rect: { x: 10, y: 100, width: 80, height: 20 }, text: 'box', createdAt: 1 });
    undo.stopCapturing();
    mine.move(0, id, [20, 120]);
    undo.stopCapturing();
    theirs.delete(0, id);
    expect(mine.get(0, id)).toBeUndefined();
    undo.undo();
    expect(mine.get(0, id)).toBeUndefined();
    expect(theirs.get(0, id)).toBeUndefined();
  });

  it('merges typing into one step and splits steps at a gesture edge', () => {
    const doc = new Y.Doc();
    const layer = new AnnotationLayer(doc, { origin: ANNOTATION_LOCAL_ORIGIN, newId: idSource('t') });
    const undo = createAnnotationUndo(doc);
    const id = layer.addTextBox({ pageIndex: 0, rect: { x: 10, y: 100, width: 80, height: 20 }, text: '', createdAt: 1 });
    undo.stopCapturing();
    layer.setText(0, id, 'a');
    layer.setText(0, id, 'ab');
    layer.setText(0, id, 'abc');
    undo.stopCapturing();
    layer.move(0, id, [30, 130]);
    undo.undo();
    expect(layer.get(0, id)).toMatchObject({ rect: { x: 10, y: 100 } });
    undo.undo();
    expect(layer.get(0, id)).toMatchObject({ text: '' });
    undo.undo();
    expect(layer.get(0, id)).toBeUndefined();
  });
});
