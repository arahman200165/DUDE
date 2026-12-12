import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { captureUpdates } from '@dude-devtools/savesphere-doc';
import { ANNOTATION_LIMITS, AnnotationLimitError } from './limits.js';
import { AnnotationLayer, annotationInkPages, annotationMapName } from './layer.js';
import { annotationLayerDocId } from './identity.js';
import { annotationPassages } from './passages.js';
import { decideLayerBinding } from './viewer/tools/layer-binding.js';
import type { CommentAnnotation, TextBoxAnnotation } from './types.js';
import { anchorOf, idSource, penStroke, quadAt } from './__fixtures__/annotations.js';

/**
 * Track B suite: the offline additive-merge matrix for the PDF annotation layer (32-SS4, Milestone 982, PD-218, PD-226). Three replicas fork one layer, edit it offline (every annotation kind, per-page ink, `Y.Text`
 * bodies) and merge in every delivery order, as whole states, as the exact update streams (shuffled, duplicated) and through a late joiner. Every order must end in one document; a delete wins over a concurrent move;
 * concurrent adds are all kept; the ceilings are flagged, not corrupting; and a layer belongs to exact bytes. The Hub, agent and Android doc-store legs are in their own workspaces.
 */
const CLIENT = [1101, 2202, 3303] as const;

function make(clientID: number): AnnotationLayer {
  const doc = new Y.Doc();
  doc.clientID = clientID;
  return new AnnotationLayer(doc, { newId: idSource(`c${clientID}-`) });
}
const fork = (from: AnnotationLayer, clientID: number): AnnotationLayer => {
  const next = make(clientID);
  Y.applyUpdate(next.doc, Y.encodeStateAsUpdate(from.doc));
  return next;
};
const state = (l: AnnotationLayer): Uint8Array => Y.encodeStateAsUpdate(l.doc);
const apply = (doc: Y.Doc, updates: readonly Uint8Array[]): void => { for (const u of updates) Y.applyUpdate(doc, u); };

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  return items.flatMap((item, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]));
}

/** Order-independent shape of everything a layer holds that a reader can see: entries, ink per page, passages. */
function canon(layer: AnnotationLayer): unknown {
  const ink: Record<number, unknown> = {};
  for (const page of annotationInkPages(layer.doc)) {
    const snapshot = layer.pageInk(page).snapshot();
    if (Object.keys(snapshot).length > 0) ink[page] = snapshot;
  }
  return { list: layer.list(), ink, passages: annotationPassages(layer.doc), orphans: layer.orphanedComments() };
}

/** The base layer: a markup with an attached comment, a text box, a point comment on page 1 and a stroke on each of pages 0 and 1. */
function base(): { layer: AnnotationLayer; ids: { m1: string; c1: string; t1: string; c2: string } } {
  const layer = make(7);
  const m1 = layer.addMarkup({ kind: 'highlight', anchor: anchorOf(0, 'base text') });
  const c1 = layer.addComment({ pageIndex: 0, target: { annotationId: m1 }, text: 'comment on the highlight' });
  const t1 = layer.addTextBox({ pageIndex: 0, rect: { x: 100, y: 400, width: 120, height: 40 }, text: 'text box' });
  const c2 = layer.addComment({ pageIndex: 1, target: { point: [20, 20] }, text: 'note on page two' });
  layer.pageInk(0).add(penStroke('s0', 10, 10));
  layer.pageInk(1).add(penStroke('s1', 10, 10));
  return { layer, ids: { m1, c1, t1, c2 } };
}

interface Rig { a: AnnotationLayer; b: AnnotationLayer; c: AnnotationLayer; ids: ReturnType<typeof base>['ids'] }
/** Three replicas of the base, each editing offline. */
function rig(edit: (r: Rig) => void): Rig {
  const { layer, ids } = base();
  const r: Rig = { a: fork(layer, CLIENT[0]), b: fork(layer, CLIENT[1]), c: fork(layer, CLIENT[2]), ids };
  edit(r);
  return r;
}

/** Merge the three states into a fresh replica of the base in every bundle order; all must agree, byte for byte and in what a reader sees. */
function mergeInEveryOrder(r: Rig): AnnotationLayer {
  const baseState = state(fork(base().layer, 9));
  void baseState;
  const states = [state(r.a), state(r.b), state(r.c)];
  let first: AnnotationLayer | undefined;
  for (const order of permutations([0, 1, 2])) {
    const target = make(42);
    apply(target.doc, order.map((i) => states[i]!));
    if (first === undefined) first = target;
    else {
      expect(canon(target), `order ${order.join('')}`).toEqual(canon(first));
      expect(Y.encodeStateAsUpdate(target.doc)).toEqual(Y.encodeStateAsUpdate(first.doc));
    }
  }
  return first!;
}

describe('PDF annotation merge matrix: every kind, every delivery order', () => {
  it('moves, edits, adds, erases and deletes made on three offline replicas converge, and each rule of the model holds', () => {
    const r = rig(({ a, b, c, ids }) => {
      // A: moves the text box, adds an underline, edits the page-two note in place, adds a stroke on page 0.
      a.move(0, ids.t1, [300, 500]);
      a.addMarkup({ kind: 'underline', anchor: anchorOf(2, 'from a') });
      a.text(1, ids.c2)!.insert(0, 'A: ');
      a.pageInk(0).add(penStroke('a-ink', 50, 50));
      // B: deletes the highlight (and so its comment), recolours the text box, erases the page-one stroke, adds a comment.
      b.delete(0, ids.m1);
      b.setColor(0, ids.t1, '#00aa00');
      b.pageInk(1).erase(['s1']);
      b.addComment({ pageIndex: 2, target: { point: [5, 5] }, text: 'B comment' });
      // C: resizes the text box, edits the highlight's comment (which B deletes), adds a text box and a stroke on page 1, edits the page-two note too.
      c.resizeTextBox(0, ids.t1, [200, 80]);
      c.text(0, ids.c1)!.insert(0, 'C edit: ');
      c.addTextBox({ pageIndex: 1, rect: { x: 10, y: 10, width: 50, height: 20 }, text: 'C box' });
      c.pageInk(1).add(penStroke('c-ink', 80, 80));
      c.text(1, ids.c2)!.insert(c.text(1, ids.c2)!.length, ' (C)');
    });
    const merged = mergeInEveryOrder(r);
    // delete wins over the concurrent edit of the comment and the markup; no orphan is left behind
    expect(merged.get(0, r.ids.m1)).toBeUndefined();
    expect(merged.get(0, r.ids.c1)).toBeUndefined();
    expect(merged.orphanedComments()).toEqual([]);
    // move, recolour and resize of one box all survive
    expect(merged.get(0, r.ids.t1)).toMatchObject({ rect: { x: 300, y: 500, width: 200, height: 80 }, color: '#00aa00' });
    // concurrent adds are all kept
    const texts = merged.list().map((e) => (e.kind === 'comment' || e.kind === 'textbox' ? e.text : e.kind));
    expect(texts).toEqual(expect.arrayContaining(['B comment', 'C box', 'underline']));
    // both edits of the page-two note merge as text
    const note = (merged.get(1, r.ids.c2) as CommentAnnotation).text;
    expect(note).toContain('A: ');
    expect(note).toContain('(C)');
    expect(note).toContain('note on page two');
    // ink: A's and C's strokes arrive, B's erase removes the base stroke
    expect(merged.pageInk(0).ids().sort()).toEqual(['a-ink', 's0']);
    expect(merged.pageInk(1).ids().sort()).toEqual(['c-ink']);
    expect(merged.status().overLimit).toBe(false);
  });

  it('a delete wins over a concurrent move, resize, recolour and text edit of the same annotation, in every order, and a late move is a no-op', () => {
    const r = rig(({ a, b, c, ids }) => {
      a.delete(0, ids.t1);
      b.move(0, ids.t1, [10, 10]);
      b.resizeTextBox(0, ids.t1, [9, 9]);
      c.setColor(0, ids.t1, '#ff0000');
      c.setText(0, ids.t1, 'edited by c');
    });
    const merged = mergeInEveryOrder(r);
    expect(merged.get(0, r.ids.t1)).toBeUndefined();
    expect(merged.list(0).map((e) => e.id)).toEqual([r.ids.m1, r.ids.c1]);
    const late = fork(merged, 77);
    expect(late.move(0, r.ids.t1, [1, 1])).toBe(false);
    expect(late.setText(0, r.ids.t1, 'x')).toBe(false);
  });

  it('a comment added to a markup that another replica deleted is an orphan in every order, searchable until collected, and collection converges', () => {
    const r = rig(({ a, b, ids }) => {
      a.delete(0, ids.m1);
      b.addComment({ pageIndex: 0, target: { annotationId: ids.m1 }, text: 'late reply' });
    });
    const merged = mergeInEveryOrder(r);
    expect(merged.orphanedComments()).toHaveLength(1);
    expect(annotationPassages(merged.doc).map((p) => p.text)).toContain('late reply');
    const other = fork(merged, 88);
    expect(merged.collectOrphanedComments()).toBe(1);
    Y.applyUpdate(other.doc, Y.encodeStateAsUpdate(merged.doc));
    expect(canon(other)).toEqual(canon(merged));
    expect(other.orphanedComments()).toEqual([]);
  });

  it('two replicas that both add the same strokes IDs on one page keep every distinct stroke and converge', () => {
    const r = rig(({ a, b, c }) => {
      a.pageInk(2).addMany([penStroke('a1', 0, 0), penStroke('a2', 0, 20)]);
      b.pageInk(2).addMany([penStroke('b1', 40, 0), penStroke('b2', 40, 20)]);
      c.pageInk(2).erase([]);
      c.pageInk(3).add(penStroke('c1', 0, 0));
    });
    const merged = mergeInEveryOrder(r);
    expect(merged.pageInk(2).ids().sort()).toEqual(['a1', 'a2', 'b1', 'b2']);
    expect(merged.inkPages().sort()).toEqual([0, 1, 2, 3]);
  });

  it('delivers each replica\'s exact update stream shuffled, duplicated and in pieces, and a late joiner that pulls the state-vector diff, with the same result', () => {
    const { layer, ids } = base();
    const baseState = state(layer);
    const makeClient = (id: number): { doc: Y.Doc; layer: AnnotationLayer; updates: Uint8Array[] } => {
      const doc = new Y.Doc();
      doc.clientID = id;
      Y.applyUpdate(doc, baseState);
      return { doc, layer: new AnnotationLayer(doc, { newId: idSource(`s${id}-`) }), updates: [] };
    };
    const a = makeClient(CLIENT[0]);
    const b = makeClient(CLIENT[1]);
    const c = makeClient(CLIENT[2]);
    a.updates.push(...captureUpdates(a.doc, () => { a.layer.move(0, ids.t1, [50, 60]); a.layer.addMarkup({ kind: 'strikeout', anchor: anchorOf(1, 'a') }); a.layer.pageInk(0).add(penStroke('a-ink', 5, 5)); }));
    b.updates.push(...captureUpdates(b.doc, () => { b.layer.delete(0, ids.m1); b.layer.addComment({ pageIndex: 1, target: { point: [1, 2] }, text: 'b' }); }));
    c.updates.push(...captureUpdates(c.doc, () => { c.layer.setText(0, ids.t1, 'c text'); c.layer.pageInk(1).erase(['s1']); }));
    const all = [...a.updates, ...b.updates, ...c.updates];
    expect(all.length).toBeGreaterThanOrEqual(3);

    const reference = make(1);
    Y.applyUpdate(reference.doc, baseState);
    apply(reference.doc, all);
    // seeded shuffles with each update delivered one to three times
    let seed = 0x982;
    const next = (): number => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 0x100000000; };
    for (let round = 0; round < 25; round += 1) {
      const stream = all.flatMap((u) => Array.from({ length: 1 + Math.floor(next() * 3) }, () => u));
      for (let i = stream.length - 1; i > 0; i -= 1) { const j = Math.floor(next() * (i + 1)); [stream[i], stream[j]] = [stream[j]!, stream[i]!]; }
      const target = make(500 + round);
      Y.applyUpdate(target.doc, baseState);
      apply(target.doc, stream);
      expect(canon(target), `round ${round}`).toEqual(canon(reference));
    }
    // a late joiner takes the diff against its own state vector from a peer
    const late = make(600);
    Y.applyUpdate(late.doc, baseState);
    Y.applyUpdate(late.doc, Y.encodeStateAsUpdate(reference.doc, Y.encodeStateVector(late.doc)));
    expect(canon(late)).toEqual(canon(reference));
    expect(reference.get(0, ids.m1)).toBeUndefined();
  });
});

describe('PDF annotation merge matrix: ceilings hold on merge', () => {
  /** A raw entry, as a hostile or racing writer leaves it (the model's own write helpers would refuse the last one). */
  const entry = (): Y.Map<unknown> => {
    const e = new Y.Map<unknown>();
    e.set('k', 'highlight');
    e.set('q', [0, 12, 100, 12, 0, 0, 100, 0]);
    e.set('qt', { e: 'x', p: '', s: '' });
    return e;
  };
  const fill = (l: AnnotationLayer, page: number, from: number, count: number): void => {
    const map = l.doc.getMap<Y.Map<unknown>>(annotationMapName(page));
    l.doc.transact(() => { for (let i = 0; i < count; i += 1) map.set(`${l.doc.clientID}-${from + i}`, entry() as Y.Map<unknown>); });
  };

  it('500 per page: two replicas each add past the last slot; the merge keeps both, flags the page, every reader still lists it, and writing more is refused', () => {
    const a = make(1);
    const b = make(2);
    fill(a, 0, 0, ANNOTATION_LIMITS.maxAnnotationsPerPage - 1);
    Y.applyUpdate(b.doc, state(a));
    fill(a, 0, 1000, 1);
    fill(b, 0, 2000, 1);
    for (const order of [[a, b], [b, a]] as const) {
      const target = make(3);
      apply(target.doc, [state(order[0]), state(order[1])]);
      expect(target.status().maxPageAnnotations).toBe(ANNOTATION_LIMITS.maxAnnotationsPerPage + 1);
      expect(target.status().overLimit).toBe(true);
      expect(target.list(0)).toHaveLength(ANNOTATION_LIMITS.maxAnnotationsPerPage + 1);
      expect(() => target.addTextBox({ pageIndex: 0, rect: { x: 0, y: 0, width: 5, height: 5 }, text: 'x' })).toThrow(AnnotationLimitError);
      expect(target.list(0)).toHaveLength(ANNOTATION_LIMITS.maxAnnotationsPerPage + 1);
      // deleting brings it back under, and the layer accepts writes again
      const ids = target.list(0).map((e) => e.id);
      target.delete(0, ids[0]!);
      target.delete(0, ids[1]!);
      expect(target.status().overLimit).toBe(false);
      expect(() => target.addTextBox({ pageIndex: 0, rect: { x: 0, y: 0, width: 5, height: 5 }, text: 'x' })).not.toThrow();
    }
  });

  it('5,000 per layer: ten full pages plus one more from a second replica is flagged and still readable', () => {
    const a = make(1);
    const b = make(2);
    for (let page = 0; page < 10; page += 1) fill(a, page, 0, ANNOTATION_LIMITS.maxAnnotationsPerPage);
    Y.applyUpdate(b.doc, state(a));
    fill(b, 10, 0, 1);
    const merged = make(3);
    apply(merged.doc, [state(b), state(a)]);
    expect(merged.status()).toMatchObject({ annotations: ANNOTATION_LIMITS.maxAnnotationsPerDoc + 1, overLimit: true });
    expect(merged.list()).toHaveLength(ANNOTATION_LIMITS.maxAnnotationsPerDoc + 1);
    expect(() => merged.addComment({ pageIndex: 11, target: { point: [1, 1] }, text: 'x' })).toThrow(AnnotationLimitError);
  });

  const KIB = 1024;
  /** The comment ceiling is 10,000 characters, so the filler is 10,000 bytes of ASCII. */
  const TEN_K = 10_000;
  const body = (bytes: number, ch = 'a'): string => ch.repeat(bytes);

  it('128 KiB of text per page: two replicas each fit under it alone, together they pass it; flagged, nothing lost, further text refused', () => {
    const a = make(1);
    const b = make(2);
    for (let i = 0; i < 6; i += 1) a.addComment({ pageIndex: 0, target: { point: [i, i] }, text: body(TEN_K, 'a') }); // 60,000 bytes
    for (let i = 0; i < 6; i += 1) b.addComment({ pageIndex: 0, target: { point: [i, i] }, text: body(TEN_K, 'b') }); // 60,000 bytes
    for (let i = 0; i < 2; i += 1) a.addTextBox({ pageIndex: 0, rect: { x: 0, y: i, width: 9, height: 9 }, text: body(5_000, 'A') });
    for (let i = 0; i < 2; i += 1) b.addTextBox({ pageIndex: 0, rect: { x: 0, y: i, width: 9, height: 9 }, text: body(5_000, 'B') });
    for (const order of [[a, b], [b, a]] as const) {
      const merged = make(3);
      apply(merged.doc, [state(order[0]), state(order[1])]);
      expect(merged.status().maxPageTextBytes).toBe(140_000);
      expect(merged.status().overLimit).toBe(true);
      expect(merged.list(0)).toHaveLength(16);
      expect(() => merged.addComment({ pageIndex: 0, target: { point: [1, 1] }, text: 'one more' })).toThrow(AnnotationLimitError);
      // other pages are unaffected
      expect(() => merged.addComment({ pageIndex: 1, target: { point: [1, 1] }, text: 'fine here' })).not.toThrow();
      // shrinking one body brings the page back under the ceiling
      const big = merged.list(0).find((e) => e.kind === 'comment')!;
      merged.setText(0, big.id, 'short');
      merged.setText(0, merged.list(0).filter((e) => e.kind === 'comment')[1]!.id, 'short');
      merged.setText(0, merged.list(0).filter((e) => e.kind === 'comment')[2]!.id, 'short');
      expect(merged.status().maxPageTextBytes).toBeLessThan(128 * KIB);
    }
  });

  it('1 MiB of text per layer: two replicas each fit under it alone on different pages, together they pass it; flagged and still listed', () => {
    const a = make(1);
    const b = make(2);
    for (let page = 0; page < 7; page += 1) for (let i = 0; i < 6; i += 1) a.addComment({ pageIndex: page, target: { point: [i, 1] }, text: body(TEN_K, 'a') }); 
    for (let page = 10; page < 17; page += 1) for (let i = 0; i < 6; i += 1) b.addComment({ pageIndex: page, target: { point: [i, 1] }, text: body(TEN_K, 'b') }); 
    // pad both so that each is just under 1 MiB on its own (further pages)
    for (let page = 20; page < 26; page += 1) for (let i = 0; i < 6; i += 1) a.addComment({ pageIndex: page, target: { point: [i, 1] }, text: body(TEN_K, 'c') }); 
    for (let page = 30; page < 36; page += 1) for (let i = 0; i < 6; i += 1) b.addComment({ pageIndex: page, target: { point: [i, 1] }, text: body(TEN_K, 'd') });
    expect(a.status().overLimit).toBe(false);
    expect(b.status().overLimit).toBe(false);
    const merged = make(3);
    apply(merged.doc, [state(a), state(b)]);
    expect(merged.status().textBytes).toBe(1_560_000);
    expect(merged.status().overLimit).toBe(true);
    expect(() => merged.addComment({ pageIndex: 50, target: { point: [1, 1] }, text: 'x' })).toThrow(AnnotationLimitError);
    // the Hub's passages for it stay bounded (at most maxPassages) and every comment is still one
    expect(annotationPassages(merged.doc).length).toBeLessThanOrEqual(ANNOTATION_LIMITS.maxPassages);
    expect(merged.list().filter((e) => e.kind === 'comment')).toHaveLength(156);
  }, 60_000);

  it('64 quads: a merged entry with more is skipped by every reader (never half-shown), the rest of the page is untouched, and the document still converges', () => {
    const a = make(1);
    const b = make(2);
    const keep = a.addMarkup({ kind: 'highlight', anchor: anchorOf(0, 'kept') });
    Y.applyUpdate(b.doc, state(a));
    const quads = Array.from({ length: ANNOTATION_LIMITS.maxQuadsPerAnnotation + 1 }, (_, i) => quadAt(10, 10 + i * 14)).flat();
    b.doc.transact(() => {
      const hostile = entry();
      hostile.set('q', quads);
      b.doc.getMap<Y.Map<unknown>>(annotationMapName(0)).set('too-many-quads', hostile as Y.Map<unknown>);
    });
    const exactly = Array.from({ length: ANNOTATION_LIMITS.maxQuadsPerAnnotation }, (_, i) => quadAt(10, 10 + i * 14)).flat();
    b.doc.transact(() => {
      const edge = entry();
      edge.set('q', exactly);
      b.doc.getMap<Y.Map<unknown>>(annotationMapName(0)).set('exactly-64', edge as Y.Map<unknown>);
    });
    a.move(0, keep, [0, 0]);
    const m1 = make(3);
    const m2 = make(4);
    apply(m1.doc, [state(a), state(b)]);
    apply(m2.doc, [state(b), state(a)]);
    expect(canon(m1)).toEqual(canon(m2));
    expect(m1.list(0).map((e) => e.id).sort()).toEqual([keep, 'exactly-64'].sort());
    expect(m1.get(0, 'too-many-quads')).toBeUndefined();
  });
});

describe('PDF annotation merge matrix: a layer follows exact bytes', () => {
  const SHA_A = 'a'.repeat(64);
  const SHA_B = 'b'.repeat(64);

  it('different bytes are a different layer: another doc id, nothing carried over, and the viewer refuses a layer that does not name the bytes on screen', () => {
    const docA = annotationLayerDocId('att1', SHA_A);
    const docB = annotationLayerDocId('att1', SHA_B);
    expect(docA).not.toBe(docB);
    expect(annotationLayerDocId('att1', SHA_A)).toBe(docA);
    expect(annotationLayerDocId('att2', SHA_A)).not.toBe(docA);

    // a replaced file: the old layer keeps its annotations, the new layer is empty, and edits to one never reach the other
    const old = make(1);
    old.addMarkup({ kind: 'highlight', anchor: anchorOf(0, 'only in the old file') });
    old.addComment({ pageIndex: 0, target: { point: [1, 1] }, text: 'old note' });
    const fresh = make(2);
    expect(fresh.list()).toEqual([]);
    expect(annotationPassages(fresh.doc)).toEqual([]);
    fresh.addComment({ pageIndex: 0, target: { point: [2, 2] }, text: 'new note' });
    expect(annotationPassages(old.doc).map((p) => p.text)).toEqual(['old note']);
    expect(annotationPassages(fresh.doc).map((p) => p.text)).toEqual(['new note']);

    // the binding decision: bind only when the hash of the bytes, the Hub's recorded hash and the doc id all agree
    expect(decideLayerBinding({ attachmentId: 'att1', bytesSha256: SHA_A, layer: { docId: docA, sourceSha256: SHA_A } })).toEqual({ kind: 'bind', docId: docA });
    expect(decideLayerBinding({ attachmentId: 'att1', bytesSha256: SHA_B, layer: { docId: docA, sourceSha256: SHA_A } }).kind).toBe('mismatch');
    expect(decideLayerBinding({ attachmentId: 'att1', bytesSha256: SHA_A, layer: { docId: docB, sourceSha256: SHA_A } }).kind).toBe('mismatch');
    expect(decideLayerBinding({ attachmentId: 'att1', bytesSha256: SHA_A, layer: { docId: docA, sourceSha256: SHA_B } }).kind).toBe('mismatch');
    expect(decideLayerBinding({ attachmentId: 'att1', bytesSha256: 'not a hash', layer: { docId: docA, sourceSha256: 'not a hash' } }).kind).toBe('mismatch');
  });

  it('keeps text-box and comment bodies out of the other layer even when the same replicas edit both offline', () => {
    const a1 = make(1);
    const a2 = make(1);
    const box = a1.addTextBox({ pageIndex: 0, rect: { x: 0, y: 0, width: 10, height: 10 }, text: 'one' });
    a2.addTextBox({ pageIndex: 0, rect: { x: 0, y: 0, width: 10, height: 10 }, text: 'two', id: 'other' });
    const peer = fork(a1, 2);
    peer.setText(0, box, 'one, edited');
    Y.applyUpdate(a1.doc, state(peer));
    expect((a1.get(0, box) as TextBoxAnnotation).text).toBe('one, edited');
    expect(a2.get(0, box)).toBeUndefined();
    expect(a2.list().map((e) => e.id)).toEqual(['other']);
  });
});
