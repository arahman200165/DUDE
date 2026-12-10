import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { InkIndex, hitGeometry, partialEraseStroke, pointInPolygon, selectionBounds, strokesHitByEraser, strokesInLasso } from './hit-test.js';
import { InkStore } from './store.js';
import { translation } from './matrix.js';
import { syntheticPage } from './__fixtures__/synthetic.js';
import type { InkPoint, PlacedStroke, Vec } from './types.js';

/** A straight horizontal stroke from (x0, y) to (x1, y), a point every 2 units, 4 ms apart. */
function hline(id: string, x0: number, x1: number, y: number, extra: Partial<PlacedStroke> = {}): PlacedStroke {
  const points: InkPoint[] = [];
  for (let x = x0, t = 0; x <= x1; x += 2, t += 4) points.push({ x, y, t, pressure: 0.5, tilt: 0.7, orientation: 3.9 });
  return { id, tool: 'pen', brush: 'marker', size: 2, color: 'auto', startTime: 100, points, ...extra };
}

describe('stroke eraser', () => {
  const strokes = [hline('a', 0, 100, 50), hline('b', 0, 100, 80), hline('c', 200, 300, 50)];
  const index = new InkIndex(strokes);

  it('hits only strokes within the radius plus half the width of the pointer', () => {
    expect(strokesHitByEraser(index, [[50, 50]], 3)).toEqual(['a']);
    expect(strokesHitByEraser(index, [[50, 53.5]], 3)).toEqual(['a']); // 3.5 <= 3 + half width 1... plus the segment gap
    expect(strokesHitByEraser(index, [[50, 56]], 3)).toEqual([]);
    expect(strokesHitByEraser(index, [[250, 52]], 3)).toEqual(['c']);
  });

  it('a pointer movement path hits every stroke it crosses, including between samples', () => {
    expect(strokesHitByEraser(index, [[20, 20], [20, 120]], 1)).toEqual(['a', 'b']);
    expect(strokesHitByEraser(index, [[150, 0], [150, 200]], 1)).toEqual([]);
  });

  it('accounts for the stroke transform', () => {
    const moved = hline('m', 0, 100, 50, { transform: translation(0, 100) });
    const idx = new InkIndex([moved]);
    expect(strokesHitByEraser(idx, [[50, 50]], 2)).toEqual([]);
    expect(strokesHitByEraser(idx, [[50, 150]], 2)).toEqual(['m']);
  });

  it('hits a single-point stroke (a dot)', () => {
    const dot = hline('dot', 10, 10, 10);
    expect(dot.points).toHaveLength(1);
    expect(strokesHitByEraser(new InkIndex([dot]), [[11, 10]], 2)).toEqual(['dot']);
    expect(strokesHitByEraser(new InkIndex([dot]), [[30, 10]], 2)).toEqual([]);
  });

  it('matches a brute-force scan on a synthetic page', () => {
    const page = syntheticPage(4, 400);
    const idx = new InkIndex(page);
    const geos = page.map(hitGeometry);
    const brute = (p: Vec, r: number): string[] =>
      geos
        .filter((g) => g.points.some((q, i) => {
          const a = q;
          const b = g.points[Math.min(i + 1, g.points.length - 1)]!;
          const dx = b[0] - a[0];
          const dy = b[1] - a[1];
          const l2 = dx * dx + dy * dy;
          const u = l2 === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2));
          return Math.hypot(p[0] - (a[0] + u * dx), p[1] - (a[1] + u * dy)) <= r + g.halfWidth;
        }))
        .map((g) => g.id)
        .sort();
    for (const p of [[100, 100], [300, 140], [500, 220], [60, 300]] as Vec[]) expect(strokesHitByEraser(idx, [p], 8)).toEqual(brute(p, 8));
  });

  it('keeps very large strokes findable', () => {
    const huge = hline('huge', -100000, 100000, 0);
    const idx = new InkIndex([huge, hline('near', 0, 10, 5)]);
    expect(strokesHitByEraser(idx, [[5000, 0]], 2)).toEqual(['huge']);
  });
});

describe('partial eraser', () => {
  let n = 0;
  const newId = (): string => `piece${++n}`;

  it('reports a miss', () => {
    expect(partialEraseStroke(hline('a', 0, 100, 50), [[50, 90]], 3, newId).kind).toBe('none');
  });

  it('cuts a stroke in two where the eraser passes and rebases the pieces', () => {
    const s = hline('a', 0, 100, 50, { color: '#aa0000', transform: translation(10, 0) });
    const r = partialEraseStroke(s, [[60, 50]], 4, newId);
    expect(r.kind).toBe('pieces');
    if (r.kind !== 'pieces') return;
    expect(r.pieces).toHaveLength(2);
    const [left, right] = r.pieces;
    expect(left!.points[0]!.x).toBe(0);
    expect(left!.points[left!.points.length - 1]!.x).toBeLessThan(50);
    expect(right!.points[0]!.x).toBeGreaterThan(50);
    expect(right!.points[right!.points.length - 1]!.x).toBe(100);
    expect(right!.points[0]!.t).toBe(0);
    expect(right!.startTime).toBeGreaterThan(s.startTime);
    for (const p of r.pieces) {
      expect(p.color).toBe('#aa0000');
      expect(p.transform).toEqual([1, 0, 0, 1, 10, 0]);
      expect(p.id).not.toBe('a');
    }
    expect(new Set(r.pieces.map((p) => p.id)).size).toBe(2);
  });

  it('erases the end of a stroke leaving one piece, and a short stroke entirely', () => {
    const s = hline('a', 0, 100, 50);
    const end = partialEraseStroke(s, [[100, 50]], 10, newId);
    expect(end.kind === 'pieces' && end.pieces).toHaveLength(1);
    expect(partialEraseStroke(hline('t', 0, 4, 50), [[2, 50]], 6, newId).kind).toBe('erased');
    expect(partialEraseStroke(hline('dot', 10, 10, 10), [[10, 10]], 2, newId).kind).toBe('erased');
  });

  it('a long eraser sweep between two samples still cuts the stroke', () => {
    const s = hline('a', 0, 100, 50);
    const r = partialEraseStroke(s, [[40, 0], [40, 100]], 1, newId);
    expect(r.kind).toBe('pieces');
  });

  it('applies through a store as one partial erase', () => {
    const store = new InkStore(new Y.Doc());
    store.add(hline('a', 0, 100, 50));
    const r = partialEraseStroke(store.get('a')!, [[50, 50]], 4, newId);
    if (r.kind !== 'pieces') throw new Error('expected pieces');
    store.partialErase('a', r.pieces);
    expect(store.size).toBe(2);
    expect(store.has('a')).toBe(false);
  });
});

describe('lasso', () => {
  const strokes = [hline('in', 20, 40, 50), hline('half', 40, 120, 50), hline('out', 300, 320, 50)];
  const index = new InkIndex(strokes);
  const loop: Vec[] = [[0, 0], [100, 0], [100, 100], [0, 100]];

  it('selects strokes with at least half their points inside the loop', () => {
    expect(strokesInLasso(index, loop)).toEqual(['half', 'in']);
    expect(strokesInLasso(index, loop, { minInsideFraction: 1 })).toEqual(['in']);
    expect(strokesInLasso(index, [[0, 0], [10, 10]])).toEqual([]);
  });

  it('tests points against concave loops', () => {
    const c: Vec[] = [[0, 0], [10, 0], [10, 10], [5, 4], [0, 10]];
    expect(pointInPolygon(2, 2, c)).toBe(true);
    expect(pointInPolygon(5, 8, c)).toBe(false);
  });

  it('computes the selection bounds including the transform', () => {
    const b = selectionBounds([hline('a', 0, 10, 0, { transform: translation(100, 50) }), hline('b', 0, 10, 0)])!;
    expect(b.x0).toBeLessThan(1);
    expect(b.x1).toBeGreaterThan(110);
    expect(b.y1).toBeGreaterThan(50);
    expect(selectionBounds([])).toBeUndefined();
  });
});
