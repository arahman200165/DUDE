import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { CanvasDoc, resolveConnector, fragmentText, generateNKeysBetween, type ElementSpec } from './src/doc.ts';
import { generatePenStroke } from './src/gen.ts';

/** Deterministic PRNG so the fuzz run is reproducible. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

function base(): { cd: CanvasDoc; zs: string[] } {
  const cd = new CanvasDoc();
  const zs = generateNKeysBetween(null, null, 40);
  let zi = 0;
  const specs: ElementSpec[] = [];
  for (let i = 0; i < 10; i++) specs.push({ id: `ink${i}`, kind: 'ink', z: zs[zi++]!, d: generatePenStroke(i + 1) });
  for (let i = 0; i < 8; i++) specs.push({ id: `shape${i}`, kind: 'shape', z: zs[zi++]!, x: [i * 100, 0], w: 80, h: 60, d: { shape: 'rect' }, s: { stroke: '#fff', sw: 2 } });
  for (let i = 0; i < 4; i++) specs.push({ id: `text${i}`, kind: 'text', z: zs[zi++]!, x: [i * 100, 200], w: 120, h: 40, text: `hello ${i}` });
  for (let i = 0; i < 3; i++) specs.push({ id: `card${i}`, kind: 'card', z: zs[zi++]!, x: [i * 200, 400], w: 180, h: 100, d: { item: `item${i}`, title: `Card ${i}` } });
  for (let i = 0; i < 2; i++) specs.push({ id: `img${i}`, kind: 'image', z: zs[zi++]!, x: [i * 200, 600], w: 160, h: 100, d: { sha: `sha${i}` } });
  for (let i = 0; i < 2; i++) specs.push({ id: `conn${i}`, kind: 'connector', z: zs[zi++]!, ba: `shape${i}`, bb: `shape${i + 1}`, pa: [0, 0], pb: [100, 0] });
  specs.push({ id: 'frame0', kind: 'frame', z: zs[zi++]!, x: [0, 0], w: 1000, h: 1000, s: { title: 'Frame' } });
  cd.addMany(specs);
  return { cd, zs };
}
function clone(cd: CanvasDoc): CanvasDoc {
  const d = new Y.Doc();
  Y.applyUpdate(d, Y.encodeStateAsUpdate(cd.doc));
  return new CanvasDoc(d);
}
function merge(a: CanvasDoc, b: CanvasDoc): void {
  const ua = Y.encodeStateAsUpdate(a.doc);
  const ub = Y.encodeStateAsUpdate(b.doc);
  Y.applyUpdate(a.doc, ub);
  Y.applyUpdate(b.doc, ua);
}

describe('offline merge of two replicas', () => {
  it('add, move, erase, z-order, connector rebinding, delete vs move: converge in both orders', () => {
    const { cd: origin } = base();
    const A = clone(origin);
    const B = clone(origin);

    // --- replica A, offline
    A.addMany([1, 2, 3, 4, 5].map((i) => ({ id: `a-ink${i}`, kind: 'ink' as const, z: A.zBetween(null, A.sortedIds().at(-1)!), d: generatePenStroke(100 + i) })));
    A.move(['shape0', 'shape1', 'shape2'], 10, 20);
    A.erase(['ink0', 'ink1']); // B moves these
    A.reorder('shape1', 'front');
    A.bindConnector('conn0', 'b', 'shape5'); // B binds the same end to shape6
    A.bindConnector('conn1', 'b', 'shape7'); // B deletes shape7
    A.setStyle('shape3', { fill: '#f00' }); // B moves shape3: both survive
    A.fragment('text0')!.get(0) instanceof Y.XmlElement && (A.fragment('text0')!.get(0) as Y.XmlElement).get(0) instanceof Y.XmlText && ((A.fragment('text0')!.get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(5, ' A');

    // --- replica B, offline
    B.addMany([1, 2, 3, 4, 5].map((i) => ({ id: `b-ink${i}`, kind: 'ink' as const, z: B.zBetween(null, B.sortedIds().at(-1)!), d: generatePenStroke(200 + i) })));
    B.move(['ink0', 'ink1', 'ink2'], 5, 5); // ink0/1 are erased by A, ink2 survives and moves
    B.move(['shape1'], -7, 3); // A moves shape1 too: LWW on x (documented)
    B.reorder('shape1', 'back'); // A: front; concurrent z writes converge to one winner
    B.bindConnector('conn0', 'b', 'shape6');
    B.bindConnector('conn0', 'a', 'shape3'); // other end: independent key, both survive
    B.erase(['shape7']);
    B.move(['shape3'], 30, 30);
    ((B.fragment('text0')!.get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, 'B ');

    // merge in both orders (plus a third replica fed the updates in reverse)
    const A2 = clone(A);
    const B2 = clone(B);
    merge(A, B);
    Y.applyUpdate(B2.doc, Y.encodeStateAsUpdate(A2.doc)); // B2 = B + A, A2 = A + B in the opposite order
    Y.applyUpdate(A2.doc, Y.encodeStateAsUpdate(B.doc));
    const C = new CanvasDoc();
    Y.applyUpdate(C.doc, Y.encodeStateAsUpdate(B.doc));
    Y.applyUpdate(C.doc, Y.encodeStateAsUpdate(origin.doc));
    Y.applyUpdate(C.doc, Y.encodeStateAsUpdate(A2.doc));

    const snaps = [A, B, A2, B2, C].map((r) => r.snapshot());
    for (const s of snaps) expect(s).toBe(snaps[0]);
    const m = A;
    // additions from both sides survive
    for (let i = 1; i <= 5; i++) {
      expect(m.has(`a-ink${i}`)).toBe(true);
      expect(m.has(`b-ink${i}`)).toBe(true);
    }
    // delete wins over move
    expect(m.has('ink0')).toBe(false);
    expect(m.has('ink1')).toBe(false);
    expect(m.has('ink2')).toBe(true);
    expect(m.els.get('ink2')!.get('x')).toEqual([5, 5]);
    expect(m.has('shape7')).toBe(false);
    // connector: a end from B, b end one deterministic winner, the dangling target falls back to the free point
    const c0 = resolveConnector(m, 'conn0')!;
    expect(c0.aBound && c0.bBound).toBe(true);
    expect((m.els.get('conn0')!.get('ba') as { id: string }).id).toBe('shape3');
    expect(['shape5', 'shape6']).toContain((m.els.get('conn0')!.get('bb') as { id: string }).id);
    const c1 = resolveConnector(m, 'conn1')!;
    expect(m.has('conn1')).toBe(true);
    expect(c1.bBound).toBe(false);
    expect(c1.b).toEqual([100, 0]);
    // restyle + move of one element both survive
    expect(m.els.get('shape3')!.get('s')).toEqual({ stroke: '#fff', sw: 2, fill: '#f00' });
    expect(m.els.get('shape3')!.get('x')).toEqual([330, 30]);
    // text: concurrent inserts into one paragraph both survive
    const t = fragmentText(m.fragment('text0')!);
    expect(t).toContain('B ');
    expect(t).toContain(' A');
    // z-order: one total order, identical everywhere
    expect(A.sortedIds()).toEqual(C.sortedIds());
    expect(new Set(A.sortedIds()).size).toBe(A.size);
    // no loss, no duplication: 40 base + 10 added - 2 erased ink - 1 erased shape
    expect(m.size).toBe(origin.size + 10 - 3);
  });

  it('two replicas that insert at the same z get distinct, deterministically ordered elements', () => {
    const { cd: origin } = base();
    const A = clone(origin);
    const B = clone(origin);
    const top = origin.sortedIds().at(-1)!;
    A.add({ id: 'zA', kind: 'shape', z: A.zBetween(null, top), x: [0, 0], w: 10, h: 10, d: { shape: 'rect' } });
    B.add({ id: 'zB', kind: 'shape', z: B.zBetween(null, top), x: [0, 0], w: 10, h: 10, d: { shape: 'rect' } });
    expect(A.els.get('zA')!.get('z')).toBe(B.els.get('zB')!.get('z')); // the collision the tie-break is for
    merge(A, B);
    expect(A.snapshot()).toBe(B.snapshot());
    const order = A.sortedIds();
    expect(order.at(-2)).toBe('zA');
    expect(order.at(-1)).toBe('zB');
    // a later insert between the colliding pair does not throw and lands above both
    const z = A.zBetween('zB', 'zA');
    expect(typeof z).toBe('string');
  });

  it('erase of an element and a later field write from another replica never resurrects it (every order)', () => {
    const { cd: origin } = base();
    for (const order of [0, 1]) {
      const A = clone(origin);
      const B = clone(origin);
      A.erase(['shape4']);
      B.move(['shape4'], 1, 1);
      B.setStyle('shape4', { fill: '#0f0' });
      B.setZ('shape4', 'zzz');
      if (order) merge(B, A);
      else merge(A, B);
      expect(A.has('shape4')).toBe(false);
      expect(B.has('shape4')).toBe(false);
    }
  });

  it('25 randomised three-replica runs converge, no erased element survives', () => {
    for (let run = 0; run < 25; run++) {
      const r = rng(1000 + run);
      const { cd: origin } = base();
      const reps = [clone(origin), clone(origin), clone(origin)];
      const erased = new Set<string>();
      let n = 0;
      for (let op = 0; op < 60; op++) {
        const rep = reps[Math.floor(r() * 3)]!;
        const ids = Array.from(rep.els.keys());
        const pick = () => ids[Math.floor(r() * ids.length)]!;
        const k = r();
        if (k < 0.25) {
          const id = `n${run}-${n++}`;
          rep.add({ id, kind: 'shape', z: rep.zBetween(null, rep.sortedIds().at(-1) ?? null), x: [r() * 1000, r() * 1000], w: 50, h: 50, d: { shape: 'rect' } });
        } else if (k < 0.45) {
          const id = pick();
          if (id) {
            rep.erase([id]);
            erased.add(id);
          }
        } else if (k < 0.7) rep.move([pick()].filter(Boolean) as string[], r() * 50, r() * 50);
        else if (k < 0.8) rep.reorder(pick(), (['front', 'back', 'forward', 'backward'] as const)[Math.floor(r() * 4)]!);
        else if (k < 0.9) rep.bindConnector(r() < 0.5 ? 'conn0' : 'conn1', r() < 0.5 ? 'a' : 'b', r() < 0.2 ? null : pick(), [r() * 100, r() * 100]);
        else if (k < 0.95) rep.setStyle(pick(), { fill: '#' + Math.floor(r() * 0xffffff).toString(16) });
        else merge(reps[0]!, reps[1]!); // random partial syncs
      }
      const order = [0, 1, 2].sort(() => r() - 0.5);
      for (const i of order) for (const j of order) if (i !== j) merge(reps[i]!, reps[j]!);
      for (const i of order) for (const j of order) if (i !== j) merge(reps[i]!, reps[j]!);
      const s0 = reps[0]!.snapshot();
      expect(reps[1]!.snapshot()).toBe(s0);
      expect(reps[2]!.snapshot()).toBe(s0);
      for (const id of erased) expect(reps[0]!.has(id)).toBe(false);
      expect(reps[0]!.sortedIds()).toEqual(reps[2]!.sortedIds());
    }
  });
});

describe('z-order helpers', () => {
  it('reorder front/back/forward/backward produce the expected sequence', () => {
    const { cd } = base();
    const first = cd.sortedIds()[0]!;
    const last = cd.sortedIds().at(-1)!;
    cd.reorder(first, 'front');
    expect(cd.sortedIds().at(-1)).toBe(first);
    cd.reorder(first, 'back');
    expect(cd.sortedIds()[0]).toBe(first);
    cd.reorder(first, 'forward');
    expect(cd.sortedIds()[1]).toBe(first);
    cd.reorder(first, 'backward');
    expect(cd.sortedIds()[0]).toBe(first);
    expect(cd.sortedIds().at(-1)).toBe(last === first ? cd.sortedIds().at(-1) : last);
  });
});
