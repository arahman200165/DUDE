import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { InkStore, type Matrix } from './src/store.ts';
import { Rng } from './src/rng.ts';
import { loadFixture } from './src/fixture.ts';
import { maxError } from './src/codec.ts';
import type { Stroke } from './src/types.ts';

const { strokes: page } = loadFixture('dense-page');
const S = (i: number, id = `s${i}`): Stroke => ({ ...page[i]!, id });

/** A replica: a Doc plus its store. clientID is fixed so runs are deterministic. */
function replica(clientID: number): InkStore {
  const doc = new Y.Doc();
  doc.clientID = clientID;
  return new InkStore(doc);
}
const sync = (a: InkStore, b: InkStore): void => {
  Y.applyUpdate(b.doc, Y.encodeStateAsUpdate(a.doc, Y.encodeStateVector(b.doc)));
  Y.applyUpdate(a.doc, Y.encodeStateAsUpdate(b.doc, Y.encodeStateVector(a.doc)));
};
/** Merge replica states into fresh docs in both orders and return their snapshots. */
function mergeBoth(a: InkStore, b: InkStore): { ab: ReturnType<InkStore['snapshot']>; ba: ReturnType<InkStore['snapshot']> } {
  const x = replica(900);
  const y = replica(901);
  Y.applyUpdate(x.doc, Y.encodeStateAsUpdate(a.doc));
  Y.applyUpdate(x.doc, Y.encodeStateAsUpdate(b.doc));
  Y.applyUpdate(y.doc, Y.encodeStateAsUpdate(b.doc));
  Y.applyUpdate(y.doc, Y.encodeStateAsUpdate(a.doc));
  return { ab: x.snapshot(), ba: y.snapshot() };
}
const T = (dx: number, dy: number): Matrix => [1, 0, 0, 1, dx, dy];

describe('stroke store: basic operations', () => {
  it('stores and reads back a stroke within the codec error', () => {
    const a = replica(1);
    const s = S(3);
    a.add(s);
    const got = a.get('s3')!;
    expect(got.points.length).toBe(s.points.length);
    expect(maxError(s.points, got.points).pos).toBeLessThan(0.016);
    expect(got.tool).toBe('pen');
    expect(got.color).toBe('auto');
    expect(got.transform).toBeUndefined();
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

  it('composes transforms and keeps points untouched (move writes only x)', () => {
    const a = replica(1);
    a.add(S(1));
    const before = a.snapshot().s1!.d;
    a.transform(['s1'], T(10, 0));
    a.transform(['s1'], T(0, 7));
    a.transform(['s1'], [2, 0, 0, 2, 0, 0]);
    expect(a.snapshot().s1!.d).toBe(before);
    expect(a.get('s1')!.transform).toEqual([2, 0, 0, 2, 20, 14]);
  });

  it('partial erase deletes the original and adds new pieces with new IDs', () => {
    const a = replica(1);
    a.add(S(1));
    const pts = S(1).points;
    a.partialErase('s1', [
      { ...S(1, 'p1'), points: pts.slice(0, 10) },
      { ...S(1, 'p2'), points: pts.slice(20) },
    ]);
    expect(a.ids().sort()).toEqual(['p1', 'p2']);
  });
});

describe('stroke store: merge semantics', () => {
  it('concurrent add/add keeps both, in both merge orders', () => {
    const a = replica(1);
    const b = replica(2);
    a.add(S(1));
    b.add(S(2));
    const { ab, ba } = mergeBoth(a, b);
    expect(Object.keys(ab)).toEqual(['s1', 's2']);
    expect(ab).toEqual(ba);
  });

  it('concurrent add of the same ID from two replicas converges (one winner, no duplicate key)', () => {
    const a = replica(1);
    const b = replica(2);
    a.add(S(1, 'dup'));
    b.add({ ...S(2, 'dup') });
    const { ab, ba } = mergeBoth(a, b);
    expect(Object.keys(ab)).toEqual(['dup']);
    expect(ab).toEqual(ba);
  });

  it('erase vs move: erase wins, in every delivery order', () => {
    const base = replica(1);
    base.addMany([S(1), S(2)]);
    const a = replica(2);
    const b = replica(3);
    Y.applyUpdate(a.doc, Y.encodeStateAsUpdate(base.doc));
    Y.applyUpdate(b.doc, Y.encodeStateAsUpdate(base.doc));
    a.erase(['s1']);
    b.transform(['s1', 's2'], T(40, 40));
    const { ab, ba } = mergeBoth(a, b);
    expect(Object.keys(ab)).toEqual(['s2']);
    expect(ab).toEqual(ba);
    expect(ab.s2!.x).toEqual([1, 0, 0, 1, 40, 40]);
    sync(a, b);
    expect(a.snapshot()).toEqual(b.snapshot());
    expect(a.ids()).toEqual(['s2']);
  });

  it('partial erase vs move: the original is gone, the pieces stay (untransformed), the rest of the selection moves', () => {
    const base = replica(1);
    base.addMany([S(1), S(2)]);
    const a = replica(2);
    const b = replica(3);
    Y.applyUpdate(a.doc, Y.encodeStateAsUpdate(base.doc));
    Y.applyUpdate(b.doc, Y.encodeStateAsUpdate(base.doc));
    const pts = S(1).points;
    a.partialErase('s1', [
      { ...S(1, 'p1'), points: pts.slice(0, 12) },
      { ...S(1, 'p2'), points: pts.slice(24) },
    ]);
    b.transform(['s1', 's2'], T(100, 0));
    const { ab, ba } = mergeBoth(a, b);
    expect(Object.keys(ab).sort()).toEqual(['p1', 'p2', 's2']);
    expect(ab).toEqual(ba);
    expect(ab.p1!.x).toBeNull();
    expect(ab.p2!.x).toBeNull();
    expect(ab.s2!.x).toEqual([1, 0, 0, 1, 100, 0]);
  });

  it('recolour vs erase: no resurrection; recolour vs move: both survive; recolour vs recolour: converges', () => {
    const base = replica(1);
    base.addMany([S(1), S(2), S(3)]);
    const a = replica(2);
    const b = replica(3);
    Y.applyUpdate(a.doc, Y.encodeStateAsUpdate(base.doc));
    Y.applyUpdate(b.doc, Y.encodeStateAsUpdate(base.doc));
    a.erase(['s1']);
    b.recolour(['s1', 's2'], '#00ff00');
    a.recolour(['s2'], '#0000ff'); // concurrent with b's recolour of s2
    a.recolour(['s3'], '#123456');
    b.transform(['s3'], T(1, 2));
    const { ab, ba } = mergeBoth(a, b);
    expect(Object.keys(ab).sort()).toEqual(['s2', 's3']);
    expect(ab).toEqual(ba);
    expect(['#00ff00', '#0000ff']).toContain(ab.s2!.c);
    expect(ab.s3!.c).toBe('#123456');
    expect(ab.s3!.x).toEqual([1, 0, 0, 1, 1, 2]);
  });

  it('two offline docs, each with many operations, merge identically in both orders without loss or duplication', () => {
    const base = replica(1);
    base.addMany(Array.from({ length: 60 }, (_, i) => S(i)));
    const a = replica(2);
    const b = replica(3);
    Y.applyUpdate(a.doc, Y.encodeStateAsUpdate(base.doc));
    Y.applyUpdate(b.doc, Y.encodeStateAsUpdate(base.doc));
    // A: add 20, erase 10, move 15, recolour 10
    for (let i = 100; i < 120; i++) a.add(S(i, `a${i}`));
    a.erase(Array.from({ length: 10 }, (_, i) => `s${i}`));
    a.transform(Array.from({ length: 15 }, (_, i) => `s${10 + i}`), T(3, 4));
    a.recolour(Array.from({ length: 10 }, (_, i) => `s${30 + i}`), '#ff00ff');
    // B: add 20, erase a different 10 and 5 overlapping with A's erase, move some of A's erased, partial erase two
    for (let i = 200; i < 220; i++) b.add(S(i, `b${i}`));
    b.erase([...Array.from({ length: 10 }, (_, i) => `s${50 + i}`), 's0', 's1', 's2', 's3', 's4']);
    b.transform(['s0', 's5', 's6', 's11'], T(-9, 9));
    b.partialErase('s20', [{ ...S(20, 'pp1'), points: S(20).points.slice(0, 8) }]);
    b.partialErase('s21', [{ ...S(21, 'pp2'), points: S(21).points.slice(8) }]);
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
    // every erased-by-either stroke is absent, every move survived on a live stroke
    expect(ab.s5).toBeUndefined();
    expect(ab.s11!.x).not.toBeNull(); // concurrent moves of the same stroke: last writer wins (not composed), both orders agree (checked above)
    expect(ab.s12!.x).toEqual([1, 0, 0, 1, 3, 4]);
  });

  it('randomised: three replicas, random ops, random sync order, always converge, no stroke survives its erase', () => {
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
            r.partialErase(id, [{ ...S(rng.int(0, 400), `r${next}`), points: S(0).points.slice(0, 6) }]);
            known.push(`r${next++}`);
            erased.add(id);
          }
        } else {
          const o = rng.pick(reps);
          if (o !== r) sync(r, o);
        }
      }
      // full sync in a random order
      for (let k = 0; k < 3; k++) for (const x of reps) for (const y of reps) if (x !== y) sync(x, y);
      const s0 = reps[0]!.snapshot();
      expect(reps[1]!.snapshot()).toEqual(s0);
      expect(reps[2]!.snapshot()).toEqual(s0);
      for (const id of erased) expect(s0[id]).toBeUndefined();
    }
  });
});

describe('stroke store: update behaviour', () => {
  it('each stroke is its own small update; replaying all updates on a new doc reproduces the state', () => {
    const a = replica(1);
    const updates: Uint8Array[] = [];
    a.doc.on('update', (u: Uint8Array) => updates.push(u));
    for (let i = 0; i < 50; i++) a.add(S(i));
    expect(updates.length).toBe(50);
    const b = replica(2);
    for (const u of updates.reverse()) Y.applyUpdate(b.doc, u); // out of order is fine (Yjs buffers pending structs)
    expect(b.snapshot()).toEqual(a.snapshot());
  });
});
