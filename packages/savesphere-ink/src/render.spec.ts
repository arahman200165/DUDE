import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { BRUSH_DEFINITIONS, defaultBrushFor, HIGHLIGHTER_TIP, PRESSURE_PEN } from './brushes.js';
import { parseInkColor, isInkColor } from './color.js';
import { InkRenderer, drawInkPaths, drawStrokes, inkPaths, outlinesToPathData, renderInkSvg, type InkCanvasContext } from './render.js';
import { InkStore } from './store.js';
import { modelInputs, pressurePenMultipliers, tessellateStroke } from './tessellate.js';
import { syntheticPage } from './__fixtures__/synthetic.js';
import type { BrushFamily, PlacedStroke, Stroke } from './types.js';

const area = (poly: number[][]): number => {
  let a = 0;
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i]!;
    const q = poly[(i + 1) % poly.length]!;
    a += p[0]! * q[1]! - q[0]! * p[1]!;
  }
  return Math.abs(a / 2);
};
const totalArea = (s: Pick<Stroke, 'brush' | 'size' | 'points'>): number => tessellateStroke(s).outlines.reduce((a, o) => a + area(o), 0);

const heavy = syntheticPage(21, 90, { style: { pressure: 0.86 }, pressureScale: 1.1 });
const normal = syntheticPage(22, 60);

describe('brush definitions', () => {
  it('defines the three stock brushes with three widths each', () => {
    expect(Object.keys(BRUSH_DEFINITIONS).sort()).toEqual(['highlighter', 'marker', 'pressure-pen']);
    for (const b of Object.values(BRUSH_DEFINITIONS)) {
      expect(b.sizes).toHaveLength(3);
      expect(b.sizes).toContain(b.defaultSize);
    }
    expect(defaultBrushFor('pen')).toBe('pressure-pen');
    expect(defaultBrushFor('highlighter')).toBe('highlighter');
    expect(BRUSH_DEFINITIONS.highlighter.defaultColor).toBe('#ffe60066');
    expect(HIGHLIGHTER_TIP.rotationDeg).toBe(150);
    expect(PRESSURE_PEN.pressure.gain).toBe(0.5);
  });
});

describe('colour', () => {
  it('parses #rrggbb and #rrggbbaa and resolves auto to the given foreground', () => {
    expect(parseInkColor('#ff8000')).toEqual({ r: 255, g: 128, b: 0, a: 1 });
    expect(parseInkColor('#ffe60066').a).toBeCloseTo(0.4, 2);
    expect(parseInkColor('auto', '#e0e0e0')).toMatchObject({ r: 224, g: 224, b: 224 });
    expect(parseInkColor('auto')).toMatchObject({ r: 0, g: 0, b: 0 });
    expect(isInkColor('auto') && isInkColor('#12345678') && !isInkColor('red') && !isInkColor('#12345')).toBe(true);
  });
});

describe('tessellation', () => {
  it('produces finite, non-degenerate outlines for every stock brush', () => {
    for (const s of heavy.slice(0, 60)) {
      for (const brush of ['pressure-pen', 'marker', 'highlighter'] as BrushFamily[]) {
        const t = tessellateStroke({ ...s, brush, size: brush === 'highlighter' ? 16 : 2.4 });
        expect(t.outlines.length).toBeGreaterThan(0);
        for (const o of t.outlines) for (const p of o) expect(Number.isFinite(p[0] + p[1])).toBe(true);
        expect(t.outlines.reduce((a, o) => a + area(o), 0)).toBeGreaterThan(0);
      }
    }
  });

  it('the pressure pen is wider than the marker at high pressure', () => {
    let pen = 0;
    let marker = 0;
    for (const s of heavy.filter((x) => x.points.length > 25).slice(0, 50)) {
      pen += totalArea({ ...s, brush: 'pressure-pen' });
      marker += totalArea({ ...s, brush: 'marker' });
    }
    expect(pen / marker).toBeGreaterThan(1.02);
  });

  it('the pressure pen tapers at the end of the stroke', () => {
    const s = normal.find((x) => x.points.length > 40)!;
    const m = modelInputs(s.points);
    const mult = pressurePenMultipliers(m, s.size);
    expect(mult[mult.length - 1]!).toBeLessThan(mult[Math.floor(mult.length / 2)]!);
  });

  it('a lateral-acceleration sign flip changes the pen (the behaviour is exercised)', () => {
    const s = heavy.filter((x) => x.points.length > 40).slice(0, 20);
    let a = 0;
    let b = 0;
    for (const x of s) {
      a += tessellateStroke(x).outlines.reduce((t, o) => t + area(o), 0);
      b += tessellateStroke(x, { accelSign: -1 }).outlines.reduce((t, o) => t + area(o), 0);
    }
    expect(Math.abs(a - b) / a).toBeGreaterThan(0.005);
  });

  it('draws single-point strokes (dots) and the empty stroke', () => {
    const dot = { ...normal[0]!, points: normal[0]!.points.slice(0, 1) };
    for (const brush of ['pressure-pen', 'marker', 'highlighter'] as BrushFamily[]) expect(tessellateStroke({ ...dot, brush }).outlines.length).toBeGreaterThan(0);
    expect(tessellateStroke({ ...dot, points: [] }).outlines).toEqual([]);
  });

  it('is deterministic: identical outlines on every run and from a fresh renderer', () => {
    const a = tessellateStroke(normal[5]!);
    const b = tessellateStroke(normal[5]!);
    expect(a).toEqual(b);
    expect(new InkRenderer().tessellate(normal[5]!)).toEqual(a);
  });
});

describe('renderer cache', () => {
  it('tessellates once per stroke and again when the brush or size changes', () => {
    const r = new InkRenderer();
    const s = normal[2]!;
    r.tessellate(s);
    r.tessellate(s);
    r.tessellate({ ...s, id: 'other' });
    expect(r.stats).toEqual({ hits: 2, misses: 1 });
    r.tessellate({ ...s, size: 4 });
    expect(r.stats.misses).toBe(2);
  });

  it('a store keeps a stroke\'s points object stable, so recolour and move do not re-tessellate', () => {
    const store = new InkStore(new Y.Doc());
    store.addMany(normal.slice(0, 10));
    const r = new InkRenderer();
    r.paths(store.strokes());
    const misses = r.stats.misses;
    store.recolour(['s0', 's1'], '#aa0000');
    store.transform(['s2'], [1, 0, 0, 1, 10, 10]);
    r.paths(store.strokes());
    expect(r.stats.misses).toBe(misses);
  });
});

describe('path list, canvas and SVG output', () => {
  const strokes: PlacedStroke[] = [
    { ...normal[0]! },
    { ...normal[1]!, color: '#d32f2f', transform: [1, 0, 0, 1, 30, 40] },
    { ...normal[2]!, tool: 'highlighter', brush: 'highlighter', size: 16, color: '#ffe60066' },
  ];

  it('resolves colour and opacity per stroke and applies the auto colour', () => {
    const paths = inkPaths(strokes, { autoColor: '#f0f0f0' });
    expect(paths.map((p) => p.color)).toEqual(['#f0f0f0', '#d32f2f', '#ffe600']);
    expect(paths[0]!.opacity).toBe(1);
    expect(paths[2]!.opacity).toBeCloseTo(0.4, 2);
    expect(paths[1]!.transform).toEqual([1, 0, 0, 1, 30, 40]);
    // bounds include the transform
    const plain = inkPaths([{ ...strokes[1]!, transform: undefined }])[0]!;
    expect(paths[1]!.bounds[0]).toBeCloseTo(plain.bounds[0] + 30, 6);
    expect(paths[1]!.bounds[3]).toBeCloseTo(plain.bounds[3] + 40, 6);
  });

  it('draws one fill per stroke to a canvas-like context and culls strokes outside the clip', () => {
    const calls: string[] = [];
    const ctx: InkCanvasContext = {
      fillStyle: '',
      globalAlpha: 1,
      save: () => calls.push('save'),
      restore: () => calls.push('restore'),
      beginPath: () => calls.push('begin'),
      moveTo: () => calls.push('m'),
      lineTo: () => calls.push('l'),
      closePath: () => calls.push('z'),
      fill: (rule) => calls.push(`fill:${rule}`),
      transform: (...m) => calls.push(`transform:${m.join(',')}`),
    };
    drawStrokes(ctx, strokes);
    expect(calls.filter((c) => c.startsWith('fill:nonzero'))).toHaveLength(3);
    expect(calls).toContain('transform:1,0,0,1,30,40');
    expect(calls.filter((c) => c === 'save')).toHaveLength(3);
    const before = calls.length;
    drawInkPaths(ctx, inkPaths(strokes), { clip: { x: 5000, y: 5000, width: 10, height: 10 } });
    expect(calls.length).toBe(before);
  });

  it('writes a deterministic SVG with a view box around the ink, opacity, transforms and no background by default', () => {
    const a = renderInkSvg(strokes);
    expect(renderInkSvg(strokes)).toBe(a);
    expect(a.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true);
    expect(a).toContain('fill-opacity="0.4"');
    expect(a).toContain('transform="matrix(1 0 0 1 30 40)"');
    expect(a).not.toContain('<rect');
    expect((a.match(/<path /g) ?? []).length).toBe(3);
    const withBg = renderInkSvg(strokes, { background: '#ffffff', viewBox: { x: 0, y: 0, width: 800, height: 600 }, width: 400, height: 300 });
    expect(withBg).toContain('width="400" height="300" viewBox="0 0 800 600"');
    expect(withBg).toContain('<rect x="0" y="0" width="800" height="600" fill="#ffffff"/>');
    expect(renderInkSvg([])).toContain('viewBox="0 0 1 1"');
  });

  it('gives identical SVG for strokes read back from a replica (store round trip)', () => {
    const doc = new Y.Doc();
    const store = new InkStore(doc);
    store.addMany(normal.slice(0, 15));
    const copy = new Y.Doc();
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
    expect(renderInkSvg(new InkStore(copy).strokes())).toBe(renderInkSvg(store.strokes()));
  });

  it('formats path data with two decimals and skips degenerate polygons', () => {
    expect(
      outlinesToPathData([
        [[0, 0], [1.234, 0], [1, 1.999]],
        [[0, 0], [1, 1]],
      ]),
    ).toBe('M0 0L1.23 0L1 2Z');
  });
});
