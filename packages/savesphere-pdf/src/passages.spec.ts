import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { currentStrokeHash, inkMapName, recognitionMapName } from '@dude-devtools/savesphere-doc';
import { ANNOTATION_LIMITS } from './limits.js';
import { AnnotationLayer, pageInkContainerId } from './layer.js';
import { annotationPassageBlockId, annotationPassages } from './passages.js';
import { anchorOf, idSource, penStroke } from './__fixtures__/annotations.js';

function writeRecognition(doc: Y.Doc, pageIndex: number, lines: string[], hash?: string): void {
  const container = pageInkContainerId(pageIndex);
  const map = doc.getMap<unknown>(recognitionMapName(container));
  doc.transact(() => {
    map.set('lines', lines.map((text) => ({ text, strokeIds: [] })));
    map.set('engine', 'test-engine');
    map.set('engineVersion', '1');
    map.set('language', 'en');
    map.set('strokeHash', hash ?? currentStrokeHash(doc, container));
    map.set('recognizedAt', 1_700_000_000_000);
    map.set('confidence', null);
    map.set('source', 'device');
  });
}

describe('annotationPassages', () => {
  it('yields comment text, text-box text and recognized ink with the page anchor, in a stable order', () => {
    const layer = new AnnotationLayer(new Y.Doc(), { newId: idSource() });
    layer.addMarkup({ kind: 'highlight', anchor: anchorOf(0) });
    const box = layer.addTextBox({ pageIndex: 7, rect: { x: 0, y: 0, width: 10, height: 10 }, text: 'Jane Doe' });
    const note = layer.addComment({ pageIndex: 2, target: { point: [0, 0] }, text: 'ask about the warranty' });
    const attached = layer.addComment({ pageIndex: 0, target: { annotationId: 'a1' }, text: 'important' });
    layer.pageInk(2).add(penStroke('s1'));
    writeRecognition(layer.doc, 2, ['buy oat milk', 'call Dana']);

    const passages = annotationPassages(layer.doc);
    expect(passages).toEqual([
      { kind: 'annotation', pageIndex: 0, annotationId: attached, text: 'important' },
      { kind: 'annotation', pageIndex: 2, annotationId: note, text: 'ask about the warranty' },
      { kind: 'annotation', pageIndex: 2, annotationId: 'ink', text: 'buy oat milk\ncall Dana' },
      { kind: 'annotation', pageIndex: 7, annotationId: box, text: 'Jane Doe' },
    ]);
    expect(passages.map(annotationPassageBlockId)).toEqual([`p0.${attached}`, `p2.${note}`, 'p2.ink', `p7.${box}`]);
  });

  it('an annotation passage follows its text: an edit changes it and a delete removes it', () => {
    const layer = new AnnotationLayer(new Y.Doc(), { newId: idSource() });
    const id = layer.addComment({ pageIndex: 1, target: { point: [0, 0] }, text: 'first' });
    layer.setText(1, id, 'second');
    expect(annotationPassages(layer.doc).map((p) => p.text)).toEqual(['second']);
    layer.delete(1, id);
    expect(annotationPassages(layer.doc)).toEqual([]);
  });

  it('skips blank text and markup, and indexes a stale ink record (stale text beats none)', () => {
    const layer = new AnnotationLayer(new Y.Doc(), { newId: idSource() });
    layer.addMarkup({ kind: 'underline', anchor: anchorOf(0) });
    layer.addComment({ pageIndex: 0, target: { point: [0, 0] }, text: '   ' });
    layer.addTextBox({ pageIndex: 0, rect: { x: 0, y: 0, width: 10, height: 10 }, text: '' });
    layer.pageInk(1).add(penStroke('s1'));
    writeRecognition(layer.doc, 1, ['old words']);
    layer.pageInk(1).add(penStroke('s2', 60, 60));
    expect(annotationPassages(layer.doc)).toEqual([{ kind: 'annotation', pageIndex: 1, annotationId: 'ink', text: 'old words' }]);
  });

  it('skips a malformed recognition record and a malformed entry, and never writes', () => {
    const doc = new Y.Doc();
    doc.getMap(inkMapName(pageInkContainerId(0))).set('x', new Y.Map());
    doc.getMap<unknown>(recognitionMapName(pageInkContainerId(0))).set('lines', 'not lines');
    doc.getMap<unknown>('annot:0').set('c1', 'a string');
    const before = Y.encodeStateAsUpdate(doc);
    expect(annotationPassages(doc)).toEqual([]);
    expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
  });

  it('bounds the number of passages and finds nothing in an empty document', () => {
    expect(annotationPassages(new Y.Doc())).toEqual([]);
    const doc = new Y.Doc();
    for (let page = 0; page < 40; page += 1) {
      const map = doc.getMap<Y.Map<unknown>>(`annot:${page}`);
      for (let i = 0; i < 300; i += 1) {
        const e = new Y.Map<unknown>();
        e.set('k', 'comment');
        e.set('o', [0, 0]);
        e.set('b', new Y.Text(`note ${page}-${i}`));
        map.set(`c${i}`, e);
      }
    }
    expect(annotationPassages(doc)).toHaveLength(ANNOTATION_LIMITS.maxPassages);
  });
});
