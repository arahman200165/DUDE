import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { InkStore } from './store.js';
import { maxPointError } from './codec.js';
import { translation } from './matrix.js';
import { Rng } from './__fixtures__/rng.js';
import { syntheticPage } from './__fixtures__/synthetic.js';
import type { PlacedStroke, Stroke } from './types.js';

const page = syntheticPage(7, 420);
const S = (i: number, id = `s${i}`): Stroke => ({ ...page[i]!, id });

function replica(clientID: number): InkStore {
  const doc = new Y.Doc();
  doc.clientID = clientID;
  return new InkStore(doc);
}
const sync = (a: InkStore, b: InkStore): void => {
  Y.applyUpdate(b.doc, Y.encodeStateAsUpdate(a.doc, Y.encodeStateVector(b.doc)));
  Y.applyUpdate(a.doc, Y.encodeStateAsUpdate(b.doc, Y.encodeStateVector(a.doc)));
};
const fork = (from: InkStore, clientID: number): InkStore => {
  const r = replica(clientID);
  Y.applyUpdate(r.doc, Y.encodeStateAsUpdate(from.doc));
  return r;
};
/** Merge two replicas' states into fresh docs in both orders and return both snapshots. */
function mergeBoth(a: InkStore, b: InkStore): { ab: ReturnType<InkStore['snapshot']>; ba: ReturnType<InkStore['snapshot']> } {
  const x = replica(900);
  const y = replica(901);
  Y.applyUpdate(x.doc, Y.encodeStateAsUpdate(a.doc));
  Y.applyUpdate(x.doc, Y.encodeStateAsUpdate(b.doc));
  Y.applyUpdate(y.doc, Y.encodeStateAsUpdate(b.doc));
  Y.applyUpdate(y.doc, Y.encodeStateAsUpdate(a.doc));
  return { ab: x.snapshot(), ba: y.snapshot() };
}
const T = (dx: number, dy: number) => translation(dx, dy);

describe('stroke store: operations', () => {
  it('stores and reads back a stroke within the codec error, with defaults for colour and transform', () => {
    const a = replica(1);
    const s = S(3);
    expect(a.add(s)).toEqual(['s3']);
    const got = a.get('s3')!;
    expect(got.points.length).toBe(s.points.length);
    expect(maxPointError(s.points, got.points).pos).toBeLessThan(0.016);
    expect(got.tool).toBe('pen');
    expect(got.brush).toBe('pressure-pen');
    expect(got.color).toBe('auto');
    expect(got.transform).toBeUndefined();
    expect(got.startTime).toBe(s.startTime);
  });

  it('keeps the shape hint and a non-auto colour, and survives a round trip through an update', () => {
    const a = replica(1);
    a.add({ ...S(1), color: '#d32f2f', shape: 'ellipse' });
    const b = replica(2);
    Y.applyUpdate(b.doc, Y.encodeStateAsUpdate(a.doc));
    const got = b.get('s1')!;
    expect(got.color).toBe('#d32f2f');
    expect(got.shape).toBe('ellipse');
  });

  it('erase deletes the key; transform and recolour of an erased stroke are no-ops', () => {
    const a = replica(1);
    a.addMany([S(1), S(2)]);
    a.erase(['s1']);
    a.transform(['s1', 's2'], T(5, 5));
    a.recolour(['s1'], '#ff0000');
    expect(a.ids()).toEqual(['s2']);
    expect(a.get('s2')!.transform).toEqual([1, 0, 0, 1, 5, 5]);
  });

  it('composes transforms and never rewrites the points (a move writes only x)', () => {
    const a = replica(1);
    a.add(S(1));
    const before = a.snapshot().s1!.d;
    a.transform(['s1'], T(10, 0));
    a.transform(['s1'], T(0, 7));
    a.transform(['s1'], [2, 0, 0, 2, 0, 0]);
    expect(a.snapshot().s1!.d).toBe(before);
    expect(a.get('s1')!.transform).toEqual([2, 0, 0, 2, 20, 14]);
    expect(a.map.get('s1')!.get('x')).toEqual([2, 0, 0, 2, 20, 14]);
  });

  it('stores a pure translation as two numbers', () => {
    const a = replica(1);
    a.add(S(1));
    a.transform(['s1'], T(3, 4));
    expect(a.map.get('s1')!.get('x')).toEqual([3, 4]);
  });

  it('rejects a singular or non-finite transform and a bad colour', () => {
    const a = replica(1);
    a.add(S(1));
    expect(() => a.transform(['s1'], [0, 0, 0, 0, 0, 0])).toThrow();
    expect(() => a.transform(['s1'], [1, 0, 0, 1, NaN, 0])).toThrow();
    expect(() => a.recolour(['s1'], 'red')).toThrow();
    expect(() => a.add({ ...S(2), color: 'blue' })).toThrow();
  });

  it('partial erase deletes the original and adds new pieces with new IDs; a piece may not reuse the ID', () => {
    const a = replica(1);
    a.add(S(1));
    const pts = S(1).points;
    expect(() => a.partialErase('s1', [{ ...S(1), points: pts.slice(0, 5) }])).toThrow(/new id/);
    a.partialErase('s1', [
      { ...S(1, 'p1'), points: pts.slice(0, 5) },
      { ...S(1, 'p2'), points: pts.slice(8) },
    ]);
    expect(a.ids().sort()).toEqual(['p1', 'p2']);
  });

  it('partial erase of an already erased stroke adds nothing (no resurrection)', () => {
    const a = replica(1);
    a.add(S(1));
    a.erase(['s1']);
    expect(a.partialErase('s1', [{ ...S(1, 'p1'), points: S(1).points.slice(0, 4) }])).toEqual([]);
    expect(a.ids()).toEqual([]);
  });

  it('refuses a document with garbage collection off', () => {
    expect(() => new InkStore(new Y.Doc({ gc: false }))).toThrow(/garbage collection/);
  });

  it('can use any named or given container, and containers are independent', () => {
    const doc = new Y.Doc();
    const a = new InkStore(doc, { container: 'ink:blockA' });
    const b = new InkStore(doc, { container: doc.getMap<Y.Map<unknown>>('ink:blockB') });
    a.add(S(1));
    expect(a.size).toBe(1);
    expect(b.size).toBe(0);
  });

  it('strokes() is in start-time order with ID ties, and returns the same points array for an unchanged stroke', () => {
    const a = replica(1);
    a.addMany([S(5), S(1), S(3)]);
    const first = a.strokes();
    expect(first.map((s) => s.startTime)).toEqual([...first.map((s) => s.startTime)].sort((x, y) => x - y));
    a.recolour(['s1'], '#123456');
    const second = a.strokes();
    expect(second.find((s) => s.id === 's1')!.points).toBe(first.find((s) => s.id === 's1')!.points);
    a.erase(['s1']);
    expect(a.strokes().map((s) => s.id)).not.toContain('s1');
  });

  it('skips a corrupt entry when listing strokes and throws on a direct read', () => {
    const a = replica(1);
    a.add(S(1));
    const bad = new Y.Map<unknown>();
    bad.set('d', new Uint8Array([9, 9, 9, 9, 9, 9, 9]));
    a.map.set('bad', bad);
    expect(a.strokes().map((s) => s.id)).toEqual(['s1']);
    expect(() => a.get('bad')).toThrow();
  });
});

describe('stroke store: merge semantics', () => {
  it('concurrent add and add keeps both, in both merge orders', () => {
    const a = replica(1);
    const b = replica(2);
    a.add(S(1));
    b.add(S(2));
    const { ab, ba } = mergeBoth(a, b);
    expect(Object.keys(ab)).toEqual(['s1', 's2']);
    expect(ab).toEqual(ba);
  });

  it('concurrent add of the same ID converges to one winner and no duplicate key', () => {
    const a = replica(1);
    const b = replica(2);
    a.add(S(1, 'dup'));
    b.add(S(2, 'dup'));
    const { ab, ba } = mergeBoth(a, b);
    expect(Object.keys(ab)).toEqual(['dup']);
    expect(ab).toEqual(ba);
  });

  it('erase vs move: the erase wins in every delivery order and the rest of the selection still moves', () => {
    const base = replica(1);
    base.addMany([S(1), S(2)]);
    const a = fork(base, 2);
    const b = fork(base, 3);
    a.erase(['s1']);
    b.transform(['s1', 's2'], T(40, 40));
    const { ab, ba } = mergeBoth(a, b);
    expect(Object.keys(ab)).toEqual(['s2']);
    expect(ab).toEqual(ba);
    expect(ab.s2!.x).toEqual([40, 40]);
    sync(a, b);
    expect(a.snapshot()).toEqual(b.snapshot());
    expect(a.ids()).toEqual(['s2']);
  });

  it('partial erase vs move: the original is gone, the pieces stay untransformed, the rest of the selection moves', () => {
    const base = replica(1);
    base.addMany([S(1), S(2)]);
    const a = fork(base, 2);
    const b = fork(base, 3);
    const pts = S(1).points;
    a.partialErase('s1', [
      { ...S(1, 'p1'), points: pts.slice(0, 4) },
      { ...S(1, 'p2'), points: pts.slice(8) },
    ]);
    b.transform(['s1', 's2'], T(100, 0));
    const { ab, ba } = mergeBoth(a, b);
    expect(Object.keys(ab).sort()).toEqual(['p1', 'p2', 's2']);
    expect(ab).toEqual(ba);
    expect(ab.p1!.x).toBeNull();
    expect(ab.p2!.x).toBeNull();
    expect(ab.s2!.x).toEqual([100, 0]);
  });

  it('recolour of a deleted stroke is a no-op and never resurrects it; recolour vs move: both survive; recolour vs recolour converges', () => {
    const base = replica(1);
    base.addMany([S(1), S(2), S(3)]);
    const a = fork(base, 2);
    const b = fork(base, 3);
    a.erase(['s1']);
    b.recolour(['s1', 's2'], '#00ff00');
    a.recolour(['s2'], '#0000ff');
    a.recolour(['s3'], '#123456');
    b.transform(['s3'], T(1, 2));
    const { ab, ba } = mergeBoth(a, b);
    expect(Object.keys(ab).sort()).toEqual(['s2', 's3']);
    expect(ab).toEqual(ba);
    expect(['#00ff00', '#0000ff']).toContain(ab.s2!.c);
    expect(ab.s3!.c).toBe('#123456');
    expect(ab.s3!.x).toEqual([1, 2]);
  });

  it('two offline replicas with many operations merge identically in both orders without loss or duplication', () => {
    const base = replica(1);
    base.addMany(Array.from({ length: 60 }, (_, i) => S(i)));
    const a = fork(base, 2);
    const b = fork(base, 3);
    for (let i = 100; i < 120; i++) a.add(S(i, `a${i}`));
    a.erase(Array.from({ length: 10 }, (_, i) => `s${i}`));
    a.transform(Array.from({ length: 15 }, (_, i) => `s${10 + i}`), T(3, 4));
    a.recolour(Array.from({ length: 10 }, (_, i) => `s${30 + i}`), '#ff00ff');
    for (let i = 200; i < 220; i++) b.add(S(i, `b${i}`));
    b.erase([...Array.from({ length: 10 }, (_, i) => `s${50 + i}`), 's0', 's1', 's2', 's3', 's4']);
    b.transform(['s0', 's5', 's6', 's11'], T(-9, 9));
    b.partialErase('s20', [{ ...S(20, 'pp1'), points: S(20).points.slice(0, 4) }]);
    b.partialErase('s21', [{ ...S(21, 'pp2'), points: S(21).points.slice(4) }]);
    const { ab, ba } = mergeBoth(a, b);
    expect(ab).toEqual(ba);
    const expected = new Set<string>();
    for (let i = 0; i < 60; i++) expected.add(`s${i}`);
    for (let i = 100; i < 120; i++) expected.add(`a${i}`);
    for (let i = 200; i < 220; i++) expected.add(`b${i}`);
    for (let i = 0; i < 10; i++) expected.delete(`s${i}`);
    for (let i = 50; i < 60; i++) expected.delete(`s${i}`);
    expected.delete('s20');
    expected.delete('s21');
    expected.add('pp1');
    expected.add('pp2');
    expect(Object.keys(ab).sort()).toEqual(Array.from(expected).sort());
    expect(ab.s5).toBeUndefined();
    expect(ab.s12!.x).toEqual([3, 4]);
  });

  it('randomised: three replicas, random operations and sync order, always converge; no erased stroke survives', () => {
    for (let seed = 1; seed <= 25; seed++) {
      const rng = new Rng(seed);
      const reps = [replica(10 + seed), replica(100 + seed), replica(200 + seed)];
      const erased = new Set<string>();
      let next = 0;
      const known: string[] = [];
      for (let step = 0; step < 60; step++) {
        const r = rng.pick(reps);
        const op = rng.next();
        if (op < 0.4 || known.length < 5) {
          const id = `r${next++}`;
          r.add(S(rng.int(0, 400), id));
          known.push(id);
        } else if (op < 0.55) {
          const id = rng.pick(known);
          if (r.has(id)) {
            r.erase([id]);
            erased.add(id);
          }
        } else if (op < 0.75) {
          r.transform([rng.pick(known), rng.pick(known)], T(rng.int(-20, 20), rng.int(-20, 20)));
        } else if (op < 0.85) {
          r.recolour([rng.pick(known)], rng.pick(['#111111', '#222222', '#333333']));
        } else if (op < 0.92) {
          const id = rng.pick(known);
          if (r.has(id)) {
            const piece: PlacedStroke = { ...S(rng.int(0, 400), `r${next}`), points: S(0).points.slice(0, 4) };
            r.partialErase(id, [piece]);
            known.push(`r${next++}`);
            erased.add(id);
          }
        } else {
          const o = rng.pick(reps);
          if (o !== r) sync(r, o);
        }
      }
      for (let k = 0; k < 3; k++) for (const x of reps) for (const y of reps) if (x !== y) sync(x, y);
      const s0 = reps[0]!.snapshot();
      expect(reps[1]!.snapshot()).toEqual(s0);
      expect(reps[2]!.snapshot()).toEqual(s0);
      for (const id of erased) expect(s0[id]).toBeUndefined();
    }
  });
});

describe('stroke store: updates and garbage collection', () => {
  it('each stroke is its own small update and replaying the updates reversed reproduces the state', () => {
    const a = replica(1);
    const updates: Uint8Array[] = [];
    a.doc.on('update', (u: Uint8Array) => updates.push(u));
    for (let i = 0; i < 50; i++) a.add(S(i));
    expect(updates.length).toBe(50);
    expect(Math.max(...updates.map((u) => u.length))).toBeLessThan(2000);
    const b = replica(2);
    for (const u of updates.reverse()) Y.applyUpdate(b.doc, u);
    expect(b.snapshot()).toEqual(a.snapshot());
  });

  it('erasing frees the binary content with gc on (the encoded state shrinks)', () => {
    const a = replica(1);
    a.addMany(Array.from({ length: 200 }, (_, i) => S(i)));
    const full = Y.encodeStateAsUpdate(a.doc).length;
    a.erase(Array.from({ length: 100 }, (_, i) => `s${i}`));
    const half = Y.encodeStateAsUpdate(a.doc).length;
    expect(half).toBeLessThan(full * 0.65);
  });
});
