import { describe, expect, it } from 'vitest';
import { fitShape, resample, snapStroke } from './shape-fit.js';
import { syntheticShapes } from './__fixtures__/synthetic.js';
import { InkStore } from './store.js';
import { tessellateStroke } from './tessellate.js';
import * as Y from 'yjs';
import type { Vec } from './types.js';

const xy = (pts: { x: number; y: number }[]): Vec[] => pts.map((p) => [p.x, p.y]);
const evalSet = syntheticShapes(41, 12, 16);

describe('shape fitting', () => {
  it('snaps at least 95 % of the hand-drawn shapes to the right class', () => {
    const shapes = evalSet.filter((s) => s.label !== 'freehand');
    const hits = shapes.filter((s) => fitShape(xy(s.points)).kind === s.label).length;
    expect(hits / shapes.length).toBeGreaterThanOrEqual(0.95);
  });

  it('snaps no freehand distractor', () => {
    const free = evalSet.filter((s) => s.label === 'freehand');
    expect(free.length).toBeGreaterThan(0);
    const snapped = free.filter((s) => fitShape(xy(s.points)).kind !== null);
    expect(snapped.map((s) => s.kind)).toEqual([]);
  });

  it('reports the error of every evaluated candidate and the fitted geometry', () => {
    const ellipse = evalSet.find((s) => s.label === 'ellipse')!;
    const r = fitShape(xy(ellipse.points));
    expect(r.kind).toBe('ellipse');
    expect(r.errors.ellipse).toBeLessThan(0.01);
    expect(r.geometry!.length).toBeGreaterThan(60);
    expect(r.geometry![0]).toEqual(r.geometry![r.geometry!.length - 1]);
    const line = fitShape(xy(evalSet.find((s) => s.label === 'line')!.points));
    expect(line.geometry).toHaveLength(2);
    const arrow = fitShape(xy(evalSet.find((s) => s.label === 'arrow')!.points));
    if (arrow.kind === 'arrow') expect(arrow.geometry).toHaveLength(5);
  });

  it('keeps tiny or short strokes freehand', () => {
    expect(fitShape([[0, 0], [1, 1], [2, 2]]).kind).toBeNull();
    expect(fitShape(Array.from({ length: 20 }, (_, i) => [i * 0.2, 0] as Vec)).kind).toBeNull();
  });

  it('a looser tolerance snaps more and a tighter one less', () => {
    const rough = evalSet.filter((s) => s.label === 'rectangle').slice(0, 6);
    const count = (tol: number): number => rough.filter((s) => fitShape(xy(s.points), { tol }).kind !== null).length;
    expect(count(0.05)).toBeLessThanOrEqual(count(1));
    expect(count(1)).toBeLessThanOrEqual(count(3));
  });

  it('resamples to evenly spaced points and keeps the ends', () => {
    const r = resample([[0, 0], [100, 0]], 11);
    expect(r).toHaveLength(11);
    expect(r[0]).toEqual([0, 0]);
    expect(r[10]![0]).toBeCloseTo(100, 6);
    expect(r[5]![0]).toBeCloseTo(50, 6);
  });
});

describe('snapStroke', () => {
  it('returns the fitted outline with averaged pen channels and time spread over the stroke duration', () => {
    const s = evalSet.find((x) => x.label === 'rectangle')!;
    const snapped = snapStroke({ points: s.points })!;
    expect(snapped.shape).toBe('rectangle');
    const pts = snapped.points;
    expect(pts[0]!.t).toBe(0);
    expect(pts[pts.length - 1]!.t).toBe(s.points[s.points.length - 1]!.t - s.points[0]!.t);
    for (let i = 1; i < pts.length; i++) expect(pts[i]!.t).toBeGreaterThanOrEqual(pts[i - 1]!.t);
    expect(new Set(pts.map((p) => p.pressure)).size).toBe(1);
    // a closed shape ends where it started
    expect(Math.hypot(pts[0]!.x - pts[pts.length - 1]!.x, pts[0]!.y - pts[pts.length - 1]!.y)).toBeLessThan(1e-6);
    // consecutive points are at most about the snap spacing apart
    for (let i = 1; i < pts.length; i++) expect(Math.hypot(pts[i]!.x - pts[i - 1]!.x, pts[i]!.y - pts[i - 1]!.y)).toBeLessThanOrEqual(6.01);
  });

  it('returns undefined for a freehand stroke and is stored as an ordinary stroke with the shape hint', () => {
    const free = evalSet.find((x) => x.label === 'freehand')!;
    expect(snapStroke({ points: free.points })).toBeUndefined();
    const line = evalSet.find((x) => x.label === 'line')!;
    const snapped = snapStroke({ points: line.points })!;
    const store = new InkStore(new Y.Doc());
    store.add({ id: 'l', tool: 'pen', brush: 'pressure-pen', size: 2.4, color: 'auto', startTime: 5, points: snapped.points, shape: snapped.shape });
    const got = store.get('l')!;
    expect(got.shape).toBe('line');
    expect(tessellateStroke(got).outlines.length).toBe(1);
    store.erase(['l']);
    expect(store.size).toBe(0);
  });

  it('a snapped line is straight', () => {
    const line = evalSet.find((x) => x.label === 'line')!;
    const { points } = snapStroke({ points: line.points })!;
    const a = points[0]!;
    const b = points[points.length - 1]!;
    for (const p of points) {
      const cross = Math.abs((b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x)) / Math.hypot(b.x - a.x, b.y - a.y);
      expect(cross).toBeLessThan(1e-6);
    }
  });
});
