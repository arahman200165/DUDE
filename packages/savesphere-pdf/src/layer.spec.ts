import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { INK_LIMITS, InkLimitError } from '@dude-devtools/savesphere-ink';
import { ANNOTATION_LIMITS, AnnotationInvalidError, AnnotationLimitError } from './limits.js';
import { AnnotationLayer, annotationInkPages, annotationMapName, annotationPages, pageInkContainerId, readPageAnnotations, replaceText } from './layer.js';
import type { CommentAnnotation, TextBoxAnnotation } from './types.js';
import { anchorOf, idSource, penStroke } from './__fixtures__/annotations.js';

function replica(clientID: number, prefix = `r${clientID}-`): AnnotationLayer {
  const doc = new Y.Doc();
  doc.clientID = clientID;
  return new AnnotationLayer(doc, { newId: idSource(prefix) });
}
const pull = (to: AnnotationLayer, from: AnnotationLayer): void => Y.applyUpdate(to.doc, Y.encodeStateAsUpdate(from.doc, Y.encodeStateVector(to.doc)));
const sync = (a: AnnotationLayer, b: AnnotationLayer): void => {
  pull(a, b);
  pull(b, a);
};
const fork = (from: AnnotationLayer, clientID: number): AnnotationLayer => {
  const next = replica(clientID);
  Y.applyUpdate(next.doc, Y.encodeStateAsUpdate(from.doc));
  return next;
};
/** Replays updates into a fresh doc in the given order and reads the whole layer. */
function mergedView(updates: Uint8Array[]): unknown {
  const doc = new Y.Doc();
  for (const u of updates) Y.applyUpdate(doc, u);
  return new AnnotationLayer(doc).list();
}

describe('AnnotationLayer: adding and reading', () => {
  it('adds a markup annotation and reads it back with its anchor', () => {
    const layer = replica(1);
    const id = layer.addMarkup({ kind: 'highlight', anchor: anchorOf(2), color: '#ffeb3b', createdAt: 1234 });
    expect(id).toBe('r1-1');
    expect(layer.get(2, id)).toEqual({ id, pageIndex: 2, kind: 'highlight', anchor: anchorOf(2), color: '#ffeb3b', createdAt: 1234 });
    expect(layer.list(2)).toHaveLength(1);
    expect(layer.list(3)).toEqual([]);
    expect(layer.pages()).toEqual([2]);
  });

  it('adds comments on a point and attached to a markup annotation', () => {
    const layer = replica(1);
    const markup = layer.addMarkup({ kind: 'underline', anchor: anchorOf(0) });
    const attached = layer.addComment({ pageIndex: 0, target: { annotationId: markup }, text: 'check this' });
    const loose = layer.addComment({ pageIndex: 0, target: { point: [10, 20] }, text: 'sticky' });
    expect(layer.get(0, attached)).toMatchObject({ kind: 'comment', target: { annotationId: markup }, text: 'check this' });
    expect(layer.get(0, loose)).toMatchObject({ kind: 'comment', target: { point: [10, 20] }, text: 'sticky' });
    expect(layer.text(0, loose)?.toString()).toBe('sticky');
    expect(layer.text(0, markup)).toBeUndefined();
  });

  it('refuses a comment attached to something that is not a markup annotation of the same page', () => {
    const layer = replica(1);
    const markup = layer.addMarkup({ kind: 'highlight', anchor: anchorOf(0) });
    const note = layer.addComment({ pageIndex: 0, target: { point: [0, 0] }, text: 'x' });
    expect(() => layer.addComment({ pageIndex: 1, target: { annotationId: markup }, text: 'x' })).toThrow(AnnotationInvalidError);
    expect(() => layer.addComment({ pageIndex: 0, target: { annotationId: note }, text: 'x' })).toThrow(AnnotationInvalidError);
    expect(() => layer.addComment({ pageIndex: 0, target: { annotationId: 'missing' }, text: 'x' })).toThrow(AnnotationInvalidError);
  });

  it('adds a text box with a default font size', () => {
    const layer = replica(1);
    const id = layer.addTextBox({ pageIndex: 4, rect: { x: 50, y: 60, width: 200, height: 30 }, text: 'Jane Doe' });
    expect(layer.get(4, id)).toEqual({ id, pageIndex: 4, kind: 'textbox', rect: { x: 50, y: 60, width: 200, height: 30 }, fontSize: 12, text: 'Jane Doe' });
  });

  it('needs an id source or an explicit id, and never reuses an id on a page', () => {
    const bare = new AnnotationLayer(new Y.Doc());
    expect(() => bare.addMarkup({ kind: 'highlight', anchor: anchorOf() })).toThrow(AnnotationInvalidError);
    expect(bare.addMarkup({ kind: 'highlight', anchor: anchorOf(), id: 'mine' })).toBe('mine');
    expect(() => bare.addMarkup({ kind: 'highlight', anchor: anchorOf(), id: 'mine' })).toThrow(AnnotationInvalidError);
    expect(() => bare.addMarkup({ kind: 'highlight', anchor: anchorOf(), id: 'ink' })).toThrow(AnnotationInvalidError);
    expect(() => bare.addMarkup({ kind: 'highlight', anchor: anchorOf(), id: 'a b' })).toThrow(AnnotationInvalidError);
  });

  it('refuses bad input and writes nothing', () => {
    const layer = replica(1);
    const before = Y.encodeStateAsUpdate(layer.doc);
    expect(() => layer.addMarkup({ kind: 'comment' as never, anchor: anchorOf() })).toThrow(AnnotationInvalidError);
    expect(() => layer.addMarkup({ kind: 'highlight', anchor: { ...anchorOf(), quads: [] } })).toThrow(AnnotationInvalidError);
    expect(() => layer.addMarkup({ kind: 'highlight', anchor: anchorOf(), color: 'yellow' })).toThrow(AnnotationInvalidError);
    expect(() => layer.addComment({ pageIndex: -1, target: { point: [0, 0] }, text: '' })).toThrow(AnnotationInvalidError);
    expect(() => layer.addComment({ pageIndex: 0, target: { point: [0, Number.NaN] }, text: '' })).toThrow(AnnotationInvalidError);
    expect(() => layer.addComment({ pageIndex: 0, target: { point: [0, 0] }, text: 'x'.repeat(ANNOTATION_LIMITS.maxCommentChars + 1) })).toThrow(AnnotationInvalidError);
    expect(() => layer.addTextBox({ pageIndex: 0, rect: { x: 0, y: 0, width: 0, height: 10 }, text: '' })).toThrow(AnnotationInvalidError);
    expect(() => layer.addTextBox({ pageIndex: 0, rect: { x: 0, y: 0, width: 10, height: 10 }, fontSize: 1, text: '' })).toThrow(AnnotationInvalidError);
    expect(Y.encodeStateAsUpdate(layer.doc)).toEqual(before);
  });

  it('skips a malformed or unknown entry instead of throwing', () => {
    const layer = replica(1);
    const good = layer.addMarkup({ kind: 'highlight', anchor: anchorOf(0) });
    layer.doc.transact(() => {
      const map = layer.doc.getMap<unknown>(annotationMapName(0));
      map.set('plain', 'a string, not an entry');
      const noKind = new Y.Map<unknown>();
      map.set('nokind', noKind);
      const badQuads = new Y.Map<unknown>();
      badQuads.set('k', 'highlight');
      badQuads.set('q', [1, 2, 3]);
      badQuads.set('qt', { e: 'x', p: '', s: '' });
      map.set('badquads', badQuads);
      const future = new Y.Map<unknown>();
      future.set('k', 'stamp');
      map.set('future', future);
      const badBox = new Y.Map<unknown>();
      badBox.set('k', 'textbox');
      badBox.set('o', [Infinity, 0]);
      map.set('badbox', badBox);
      map.set('bad id!', new Y.Map<unknown>());
    });
    expect(readPageAnnotations(layer.doc, 0).map((a) => a.id)).toEqual([good]);
  });

  it('ignores root types that are not valid page maps', () => {
    const doc = new Y.Doc();
    doc.getMap('annot:10000').set('x', new Y.Map());
    doc.getMap('annot:01').set('x', new Y.Map());
    doc.getMap('annot:3').set('x', new Y.Map());
    doc.getMap('ink:pg99999');
    doc.getMap('ink:pg2');
    expect(annotationPages(doc)).toEqual([3]);
    expect(annotationInkPages(doc)).toEqual([2]);
  });
});

describe('AnnotationLayer: editing', () => {
  it('moves, resizes, recolours and edits text', () => {
    const layer = replica(1);
    const box = layer.addTextBox({ pageIndex: 0, rect: { x: 1, y: 2, width: 100, height: 20 }, text: 'a' });
    expect(layer.move(0, box, [5, 6])).toBe(true);
    expect(layer.resizeTextBox(0, box, [150, 40])).toBe(true);
    expect(layer.setFontSize(0, box, 18)).toBe(true);
    expect(layer.setColor(0, box, '#112233')).toBe(true);
    expect(layer.setText(0, box, 'abc')).toBe(true);
    expect(layer.get(0, box)).toMatchObject({ rect: { x: 5, y: 6, width: 150, height: 40 }, fontSize: 18, color: '#112233', text: 'abc' });
    const comment = layer.addComment({ pageIndex: 0, target: { point: [1, 1] }, text: 'x' });
    expect(layer.move(0, comment, [9, 9])).toBe(true);
    expect(layer.get(0, comment)).toMatchObject({ target: { point: [9, 9] } });
  });

  it('refuses edits that do not fit the annotation kind, or a missing one, without writing', () => {
    const layer = replica(1);
    const markup = layer.addMarkup({ kind: 'highlight', anchor: anchorOf(0) });
    const before = Y.encodeStateAsUpdate(layer.doc);
    expect(layer.move(0, markup, [1, 1])).toBe(false);
    expect(layer.resizeTextBox(0, markup, [10, 10])).toBe(false);
    expect(layer.setText(0, markup, 'x')).toBe(false);
    expect(layer.move(0, 'missing', [1, 1])).toBe(false);
    expect(layer.setColor(0, 'missing', '#000000')).toBe(false);
    expect(layer.delete(0, 'missing')).toBe(false);
    expect(Y.encodeStateAsUpdate(layer.doc)).toEqual(before);
  });

  it('deletes an annotation, and a markup annotation takes its attached comments with it', () => {
    const layer = replica(1);
    const markup = layer.addMarkup({ kind: 'highlight', anchor: anchorOf(0) });
    const attached = layer.addComment({ pageIndex: 0, target: { annotationId: markup }, text: 'a' });
    const loose = layer.addComment({ pageIndex: 0, target: { point: [0, 0] }, text: 'b' });
    expect(layer.delete(0, markup)).toBe(true);
    expect(layer.get(0, markup)).toBeUndefined();
    expect(layer.get(0, attached)).toBeUndefined();
    expect(layer.get(0, loose)).toBeDefined();
  });

  it('replaceText writes only the part that changed', () => {
    const doc = new Y.Doc();
    const text = doc.getText('t');
    text.insert(0, 'the quick fox');
    const seen: string[] = [];
    text.observe((event) => seen.push(JSON.stringify(event.delta)));
    replaceText(text, 'the quick brown fox');
    expect(text.toString()).toBe('the quick brown fox');
    expect(seen).toEqual(['[{"retain":10},{"insert":"brown "}]']);
    replaceText(text, 'the quick brown fox');
    expect(seen).toHaveLength(1);
    replaceText(text, '');
    expect(text.toString()).toBe('');
  });
});

describe('AnnotationLayer: limits', () => {
  it('refuses the annotation past the per-page count and the per-document count', () => {
    const layer = replica(1);
    for (let i = 0; i < ANNOTATION_LIMITS.maxAnnotationsPerPage; i += 1) layer.addMarkup({ kind: 'highlight', anchor: anchorOf(0), id: `p0-${i}` });
    expect(() => layer.addMarkup({ kind: 'highlight', anchor: anchorOf(0), id: 'one-more' })).toThrow(expect.objectContaining({ reason: 'page-count' }));
    expect(layer.list(0)).toHaveLength(ANNOTATION_LIMITS.maxAnnotationsPerPage);
    // Fill ten pages to the doc ceiling, then one page more.
    const full = replica(2);
    let n = 0;
    for (let page = 0; page < ANNOTATION_LIMITS.maxAnnotationsPerDoc / ANNOTATION_LIMITS.maxAnnotationsPerPage; page += 1) {
      for (let i = 0; i < ANNOTATION_LIMITS.maxAnnotationsPerPage; i += 1) full.doc.getMap<Y.Map<unknown>>(annotationMapName(page)).set(`x${n++}`, markupEntry());
    }
    expect(full.status().annotations).toBe(ANNOTATION_LIMITS.maxAnnotationsPerDoc);
    expect(() => full.addMarkup({ kind: 'highlight', anchor: anchorOf(50), id: 'over' })).toThrow(expect.objectContaining({ reason: 'doc-count' }));
  });

  it('refuses text past the per-page and per-document byte ceilings', () => {
    const layer = replica(1);
    const chunk = 'é'.repeat(ANNOTATION_LIMITS.maxCommentChars); // 2 bytes per character
    const perPage = Math.floor(ANNOTATION_LIMITS.maxTextBytesPerPage / (chunk.length * 2));
    for (let i = 0; i < perPage; i += 1) layer.addComment({ pageIndex: 0, target: { point: [0, 0] }, text: chunk });
    expect(() => layer.addComment({ pageIndex: 0, target: { point: [0, 0] }, text: chunk })).toThrow(expect.objectContaining({ reason: 'page-text-bytes' }));
    let refusal: unknown;
    for (let page = 1; page < 100 && refusal === undefined; page += 1) {
      try {
        for (let i = 0; i < perPage; i += 1) layer.addComment({ pageIndex: page, target: { point: [0, 0] }, text: chunk });
      } catch (error) {
        refusal = error;
      }
    }
    expect(refusal).toMatchObject({ reason: 'doc-text-bytes' });
    expect(layer.status().textBytes).toBeLessThanOrEqual(ANNOTATION_LIMITS.maxTextBytesPerDoc);
  });

  it('applies the text ceilings to an edit that grows a comment', () => {
    const layer = replica(1);
    for (let i = 0; i < 6; i += 1) layer.addComment({ pageIndex: 0, target: { point: [0, 0] }, text: 'é'.repeat(ANNOTATION_LIMITS.maxCommentChars) });
    const last = layer.addComment({ pageIndex: 0, target: { point: [0, 0] }, text: 'a'.repeat(ANNOTATION_LIMITS.maxCommentChars) });
    const before = Y.encodeStateAsUpdate(layer.doc);
    expect(() => layer.setText(0, last, '€'.repeat(ANNOTATION_LIMITS.maxCommentChars))).toThrow(AnnotationLimitError);
    expect(() => layer.setText(0, last, 'a'.repeat(ANNOTATION_LIMITS.maxCommentChars + 1))).toThrow(AnnotationInvalidError);
    expect(Y.encodeStateAsUpdate(layer.doc)).toEqual(before);
    expect(layer.setText(0, last, 'short')).toBe(true);
  });

  it('flags a merged layer that passes a limit instead of rejecting the merge', () => {
    const a = replica(1);
    const b = replica(2);
    for (let i = 0; i < ANNOTATION_LIMITS.maxAnnotationsPerPage; i += 1) {
      a.doc.getMap<Y.Map<unknown>>(annotationMapName(0)).set(`a${i}`, markupEntry());
    }
    sync(a, b);
    b.doc.getMap<Y.Map<unknown>>(annotationMapName(0)).set('b-last', markupEntry());
    a.doc.getMap<Y.Map<unknown>>(annotationMapName(0)).set('a-last', markupEntry());
    expect(a.status().overLimit).toBe(true);
    sync(a, b);
    expect(a.status().maxPageAnnotations).toBe(ANNOTATION_LIMITS.maxAnnotationsPerPage + 2);
    expect(a.status().overLimit).toBe(true);
    expect(b.status().overLimit).toBe(true);
    expect(replica(3).status().overLimit).toBe(false);
  });
});

function markupEntry(): Y.Map<unknown> {
  const e = new Y.Map<unknown>();
  e.set('k', 'highlight');
  e.set('q', [0, 12, 100, 12, 0, 0, 100, 0]);
  e.set('qt', { e: 'x', p: '', s: '' });
  return e;
}

describe('AnnotationLayer: merging (PD-226, PD-219)', () => {
  it('keeps concurrent additions on the same page, in any delivery order', () => {
    const a = replica(1);
    const b = replica(2);
    const c = replica(3);
    a.addMarkup({ kind: 'highlight', anchor: anchorOf(0, 'one') });
    b.addMarkup({ kind: 'underline', anchor: anchorOf(0, 'two') });
    c.addComment({ pageIndex: 0, target: { point: [1, 1] }, text: 'three' });
    const updates = [a, b, c].map((r) => Y.encodeStateAsUpdate(r.doc));
    const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
    const views = orders.map((o) => JSON.stringify(mergedView(o.map((i) => updates[i]!))));
    expect(new Set(views).size).toBe(1);
    expect(JSON.parse(views[0]!)).toHaveLength(3);
  });

  it('a delete wins over a concurrent move, and a late move of a deleted annotation is a no-op', () => {
    const a = replica(1);
    const box = a.addTextBox({ pageIndex: 0, rect: { x: 0, y: 0, width: 50, height: 20 }, text: 'x' });
    const b = fork(a, 2);
    a.delete(0, box);
    b.move(0, box, [300, 300]);
    b.setColor(0, box, '#ff0000');
    sync(a, b);
    expect(a.get(0, box)).toBeUndefined();
    expect(b.get(0, box)).toBeUndefined();
    expect(a.list()).toEqual([]);
    // A move that arrives after the delete changes nothing.
    const c = fork(a, 3);
    expect(c.move(0, box, [1, 1])).toBe(false);
  });

  it('a move and a resize and a recolour of one annotation all survive', () => {
    const a = replica(1);
    const box = a.addTextBox({ pageIndex: 0, rect: { x: 0, y: 0, width: 50, height: 20 }, text: 'x' });
    const b = fork(a, 2);
    const c = fork(a, 3);
    a.move(0, box, [40, 40]);
    b.resizeTextBox(0, box, [90, 30]);
    c.setColor(0, box, '#00ff00');
    sync(a, b);
    sync(a, c);
    sync(b, c);
    for (const r of [a, b, c]) expect(r.get(0, box)).toMatchObject({ rect: { x: 40, y: 40, width: 90, height: 30 }, color: '#00ff00' });
  });

  it('concurrent edits of one comment converge and keep both edits', () => {
    const a = replica(1);
    const id = a.addComment({ pageIndex: 1, target: { point: [0, 0] }, text: 'hello world' });
    const b = fork(a, 2);
    a.text(1, id)!.insert(5, ',');
    b.text(1, id)!.insert(11, '!');
    b.setText(1, id, 'hello world! (b)');
    sync(a, b);
    const merged = (a.get(1, id) as CommentAnnotation).text;
    expect(merged).toBe((b.get(1, id) as CommentAnnotation).text);
    expect(merged).toContain('hello,');
    expect(merged).toContain('world! (b)');
  });

  it('a markup deleted on one replica while another comments on it leaves an orphan that can be collected', () => {
    const a = replica(1);
    const markup = a.addMarkup({ kind: 'highlight', anchor: anchorOf(0) });
    const b = fork(a, 2);
    a.delete(0, markup);
    const comment = b.addComment({ pageIndex: 0, target: { annotationId: markup }, text: 'late' });
    sync(a, b);
    expect(a.orphanedComments()).toEqual([{ pageIndex: 0, id: comment }]);
    expect(a.get(0, comment)).toBeDefined();
    expect(a.collectOrphanedComments()).toBe(1);
    sync(a, b);
    expect(b.list()).toEqual([]);
    expect(b.collectOrphanedComments()).toBe(0);
  });

  it('two replicas that exchange everything end with the same bytes of state', () => {
    const a = replica(1);
    const b = replica(2);
    a.addMarkup({ kind: 'strikeout', anchor: anchorOf(3) });
    b.addTextBox({ pageIndex: 3, rect: { x: 1, y: 1, width: 10, height: 10 }, text: 'b' });
    a.pageInk(0).add(penStroke('sa'));
    b.pageInk(0).add(penStroke('sb', 40, 40));
    sync(a, b);
    expect(Y.encodeStateAsUpdate(a.doc)).toEqual(Y.encodeStateAsUpdate(b.doc));
    expect(a.pageInk(0).ids().sort()).toEqual(['sa', 'sb']);
  });
});

describe('AnnotationLayer: page ink', () => {
  it('keeps a page\'s strokes in the ink engine\'s container', () => {
    const layer = replica(1);
    const ink = layer.pageInk(5);
    ink.add(penStroke('s1'));
    expect(layer.doc.share.has(`ink:${pageInkContainerId(5)}`)).toBe(true);
    expect(layer.inkPages()).toEqual([5]);
    expect(layer.status().inkStrokes).toBe(1);
    expect(layer.pages()).toEqual([]);
    ink.erase(['s1']);
    expect(layer.inkPages()).toEqual([]);
  });

  it('counts ink across pages against the per-document byte ceiling', () => {
    const layer = replica(1);
    layer.pageInk(0).add(penStroke('s1'));
    const used = layer.status().inkBytes;
    expect(used).toBeGreaterThan(0);
    // A second page sees the first page's bytes: shrink nothing, but a stroke that cannot fit is refused through the shared accounting.
    const other = layer.pageInk(1);
    expect(other.status().otherBytes).toBe(used);
    expect(() => other.add({ ...penStroke('big', 0, 0, INK_LIMITS.maxPointsPerStroke), id: 'big' })).not.toThrow();
  });

  it('applies the ink stroke ceiling per page', () => {
    const layer = replica(1);
    const ink = layer.pageInk(0);
    const strokes = Array.from({ length: INK_LIMITS.maxStrokesPerContainer + 1 }, (_, i) => penStroke(`s${i}`, 1, 1, 2));
    expect(() => ink.addMany(strokes)).toThrow(InkLimitError);
    expect(ink.size).toBe(0);
  });

  it('refuses a page index outside the layer', () => {
    expect(() => replica(1).pageInk(ANNOTATION_LIMITS.maxPageIndex + 1)).toThrow(AnnotationInvalidError);
  });
});

describe('AnnotationLayer: undo origin', () => {
  it('tags every write with the configured origin so a Y.UndoManager can track exactly them', () => {
    const doc = new Y.Doc();
    const origin = Symbol('local');
    const layer = new AnnotationLayer(doc, { origin, newId: idSource() });
    const undo = new Y.UndoManager(doc.getMap(annotationMapName(0)), { trackedOrigins: new Set([origin]) });
    const id = layer.addTextBox({ pageIndex: 0, rect: { x: 0, y: 0, width: 10, height: 10 }, text: 'x' });
    expect((layer.get(0, id) as TextBoxAnnotation).text).toBe('x');
    undo.undo();
    expect(layer.get(0, id)).toBeUndefined();
    undo.redo();
    expect(layer.get(0, id)).toBeDefined();
  });
});
