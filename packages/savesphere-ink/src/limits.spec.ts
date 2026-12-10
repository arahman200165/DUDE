import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { INK_LIMITS, PORTABLE_UNIT_CM } from './constants.js';
import { InkLimitError, chunkItems, inkStatus, measureInkDoc, measureInkMap, splitStroke, strokeCost } from './limits.js';
import { InkStore } from './store.js';
import { packStrokeData } from './stroke-data.js';
import { longStroke, syntheticPage } from './__fixtures__/synthetic.js';
import type { Stroke } from './types.js';

const page = syntheticPage(3, 120);
const S = (i: number, id = `s${i}`): Stroke => ({ ...page[i % page.length]!, id });
const newStore = (opt: ConstructorParameters<typeof InkStore>[1] = {}): InkStore => new InkStore(new Y.Doc(), opt);

describe('constants', () => {
  it('records the PD-219 values', () => {
    expect(INK_LIMITS).toEqual({
      maxStrokesPerContainer: 4000,
      maxInkBytesPerNote: 3 * 1024 * 1024,
      strokeByteOverhead: 32,
      maxPointsPerStroke: 12000,
      transformChunk: 500,
      pasteChunk: 400,
      transactionByteBudget: 48 * 1024,
    });
    expect(PORTABLE_UNIT_CM).toBe(2.54 / 96);
  });
});

describe('size counting', () => {
  it('counts the sum over strokes of the stored bytes plus 32', () => {
    const store = newStore();
    const list = [S(1), S(2), S(3)];
    store.addMany(list);
    const expected = list.reduce((a, s) => a + strokeCost(packStrokeData(s).length), 0);
    expect(store.usage()).toEqual({ strokes: 3, bytes: expected });
    expect(measureInkMap(store.map)).toEqual(store.usage());
    expect(strokeCost(100)).toBe(132);
  });

  it('measures several containers of one document', () => {
    const doc = new Y.Doc();
    const a = new InkStore(doc, { container: 'ink:a' });
    const b = new InkStore(doc, { container: 'ink:b' });
    a.addMany([S(1), S(2)]);
    b.add(S(3));
    expect(measureInkDoc(doc, ['ink:a', 'ink:b', 'ink:none'])).toEqual({ strokes: 3, bytes: a.usage().bytes + b.usage().bytes });
  });

  it('status flags full and over-limit states', () => {
    expect(inkStatus({ strokes: 10, bytes: 1000 }).full).toBe(false);
    expect(inkStatus({ strokes: 4000, bytes: 1000 })).toMatchObject({ full: true, overLimit: false, strokesRemaining: 0 });
    expect(inkStatus({ strokes: 4001, bytes: 1000 }).overLimit).toBe(true);
    expect(inkStatus({ strokes: 5, bytes: 3 * 1024 * 1024 - 10 })).toMatchObject({ full: true, overLimit: false });
    expect(inkStatus({ strokes: 5, bytes: 3 * 1024 * 1024 + 1 }).overLimit).toBe(true);
    expect(inkStatus({ strokes: 5, bytes: 1000 }, 3 * 1024 * 1024).full).toBe(true);
  });
});

describe('limits', () => {
  it('rejects the stroke that would exceed 4,000 per container and writes nothing', () => {
    const store = newStore();
    const tiny = (i: number): Stroke => ({ ...S(0, `t${i}`), points: S(0).points.slice(0, 2) });
    store.addMany(Array.from({ length: 4000 }, (_, i) => tiny(i)));
    expect(store.size).toBe(4000);
    expect(store.status()).toMatchObject({ full: true, overLimit: false });
    let err: unknown;
    try {
      store.add(tiny(9999));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(InkLimitError);
    expect((err as InkLimitError).reason).toBe('strokes');
    expect(store.size).toBe(4000);
    // erasing makes room again
    store.erase(['t0']);
    expect(() => store.add(tiny(9999))).not.toThrow();
  });

  it('rejects a paste that would cross the container limit as a whole', () => {
    const store = newStore();
    const tiny = (i: number): Stroke => ({ ...S(0, `t${i}`), points: S(0).points.slice(0, 2) });
    store.addMany(Array.from({ length: 3990 }, (_, i) => tiny(i)));
    expect(() => store.addMany(Array.from({ length: 20 }, (_, i) => tiny(5000 + i)))).toThrow(InkLimitError);
    expect(store.size).toBe(3990);
  });

  it('rejects ink over 3 MiB per note, counting the note\'s other containers', () => {
    const other = 3 * 1024 * 1024 - 100;
    const store = newStore({ otherInkBytes: () => other });
    expect(() => store.add(S(1))).toThrow(InkLimitError);
    try {
      store.add(S(1));
    } catch (e) {
      expect((e as InkLimitError).reason).toBe('bytes');
    }
    expect(store.size).toBe(0);
    const roomy = newStore({ otherInkBytes: () => 1000 });
    expect(() => roomy.add(S(1))).not.toThrow();
  });

  it('counts the replaced bytes when a partial erase swaps one stroke for its pieces', () => {
    const big = longStroke(6000);
    const cost = strokeCost(packStrokeData(big).length);
    const store = newStore({ otherInkBytes: () => 3 * 1024 * 1024 - cost - 10 });
    store.add(big);
    // the pieces together are smaller than the original, so the swap fits although an add of the same size would not
    const pts = big.points;
    expect(() => store.partialErase('long', [{ ...big, id: 'p1', points: pts.slice(0, 2000) }, { ...big, id: 'p2', points: pts.slice(4000) }])).not.toThrow();
    expect(store.ids().sort()).toEqual(['p1', 'p2']);
  });

  it('rejects a stroke over 12,000 points unless the store can name the split pieces', () => {
    const long = longStroke(25000);
    const plain = newStore();
    expect(() => plain.add(long)).toThrow(/12000 points/);
    let n = 0;
    const store = newStore({ newId: () => `long-${++n}` });
    const written = store.add(long);
    expect(written).toEqual(['long', 'long-1', 'long-2']);
    expect(store.size).toBe(3);
    const stored = store.strokes();
    for (const s of stored) expect(s.points.length).toBeLessThanOrEqual(INK_LIMITS.maxPointsPerStroke);
    // pieces join end to end and time is rebased
    const first = store.get('long')!;
    const second = store.get('long-1')!;
    expect(second.points[0]!.x).toBeCloseTo(first.points[first.points.length - 1]!.x, 1);
    expect(second.points[0]!.t).toBe(0);
    expect(second.startTime).toBe(long.startTime + first.points[first.points.length - 1]!.t);
  });

  it('splitStroke keeps short strokes and covers every point of a long one', () => {
    const short = S(1);
    expect(splitStroke(short, () => 'x')).toEqual([short]);
    const long = longStroke(100);
    const pieces = splitStroke(long, (i) => `p${i}`, 30);
    expect(pieces.map((p) => p.id)).toEqual(['long', 'p1', 'p2', 'p3']);
    expect(pieces.reduce((a, p) => a + p.points.length, 0)).toBe(100 + 3);
    expect(pieces[3]!.points[pieces[3]!.points.length - 1]).toEqual({ ...long.points[99]!, t: long.points[99]!.t - pieces[3]!.startTime + long.startTime });
  });
});

describe('transaction chunking', () => {
  it('writes a lasso transform of 1,200 strokes in transactions of at most 500', () => {
    const store = newStore();
    const tiny = (i: number): Stroke => ({ ...S(0, `t${i}`), points: S(0).points.slice(0, 2) });
    store.addMany(Array.from({ length: 1200 }, (_, i) => tiny(i)));
    const sizes: number[] = [];
    store.doc.on('afterTransaction', (tr: Y.Transaction) => {
      if (tr.changed.size > 0) sizes.push(tr.changed.size); // one changed entry map per stroke written
    });
    store.transform(store.ids(), [1, 0, 0, 1, 5, 5]);
    expect(sizes).toEqual([500, 500, 200]);
    store.recolour(store.ids(), '#112233');
    expect(sizes.length).toBe(6);
  });

  it('writes a paste of 1,000 strokes in transactions of at most 400', () => {
    const store = newStore();
    const updates: number[] = [];
    store.doc.on('update', () => updates.push(1));
    store.addMany(Array.from({ length: 1000 }, (_, i) => ({ ...S(0, `t${i}`), points: S(0).points.slice(0, 2) })));
    expect(updates.length).toBe(3);
  });

  it('chunkItems also closes a transaction at the byte budget', () => {
    expect(chunkItems([1, 2, 3, 4, 5], 2).map((c) => c.length)).toEqual([2, 2, 1]);
    expect(chunkItems([30, 30, 30, 30], 400, (n) => n, 70).map((c) => c.length)).toEqual([2, 2]);
    expect(chunkItems([200], 400, (n) => n, 70)).toEqual([[200]]);
    expect(chunkItems([], 5)).toEqual([]);
  });

  it('flags (does not reject) a merged state over the limit', () => {
    const a = newStore();
    const b = newStore();
    const tiny = (p: string, i: number): Stroke => ({ ...S(0, `${p}${i}`), points: S(0).points.slice(0, 2) });
    a.addMany(Array.from({ length: 2500 }, (_, i) => tiny('a', i)));
    b.addMany(Array.from({ length: 2500 }, (_, i) => tiny('b', i)));
    Y.applyUpdate(a.doc, Y.encodeStateAsUpdate(b.doc));
    expect(a.size).toBe(5000);
    expect(a.status()).toMatchObject({ overLimit: true, full: true });
    expect(() => a.add(tiny('c', 0))).toThrow(InkLimitError);
  });
});
