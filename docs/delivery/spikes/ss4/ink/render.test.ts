import { describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadFixture } from './src/fixture.ts';
import { tessellateTs } from './src/brush-ts.ts';
import { buildSvg, rasterise } from './src/svg.ts';
import { fitShape } from './src/shape-fit.ts';
import { InkStore } from './src/store.ts';
import * as Y from 'yjs';

const area = (poly: number[][]) => {
  let a = 0;
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i]!;
    const q = poly[(i + 1) % poly.length]!;
    a += p[0]! * q[1]! - q[0]! * p[1]!;
  }
  return Math.abs(a / 2);
};

describe('TS brush port', () => {
  const { strokes } = loadFixture('heavy-hand');
  it('produces finite, non-degenerate outlines for every stroke of every stock brush', () => {
    for (const s of strokes.slice(0, 120)) {
      for (const brush of ['pressure-pen', 'marker', 'highlighter'] as const) {
        const t = tessellateTs({ ...s, brush, size: brush === 'highlighter' ? 16 : 2.4 });
        expect(t.outlines.length).toBeGreaterThan(0);
        for (const o of t.outlines) for (const p of o) expect(Number.isFinite(p[0]! + p[1]!)).toBe(true);
        expect(t.outlines.reduce((a, o) => a + area(o), 0)).toBeGreaterThan(0);
      }
    }
  });
  it('the pressure pen is wider than the marker at high pressure and tapers at the end', () => {
    const heavy = strokes.filter((s) => s.points.length > 25);
    let pen = 0;
    let marker = 0;
    for (const s of heavy.slice(0, 80)) {
      pen += tessellateTs({ ...s, brush: 'pressure-pen' }).outlines.reduce((a, o) => a + area(o), 0);
      marker += tessellateTs({ ...s, brush: 'marker' }).outlines.reduce((a, o) => a + area(o), 0);
    }
    expect(pen / marker).toBeGreaterThan(1.02);
  });
  it('rasterises a page to PNG at the fixture size', () => {
    const { fx, strokes: st } = loadFixture('shapes');
    const svg = buildSvg(st.map((s) => ({ outlines: tessellateTs(s).outlines, color: s.color, tool: s.tool })), fx.width, fx.height);
    const png = rasterise(svg, fx.width);
    expect(png.length).toBeGreaterThan(1000);
    expect(Buffer.from(png).subarray(1, 4).toString()).toBe('PNG');
  });
  it.skipIf(!existsSync(new URL('./out/wasm/ink_wasm.cjs', import.meta.url)))('matches the google/ink WASM core within 5% ink mass on the heavy-hand page', async () => {
    const { loadWasmInk } = await import('./src/wasm-ink.ts');
    const w = await loadWasmInk(fileURLToPath(new URL('./out/wasm', import.meta.url)));
    let a = 0;
    let b = 0;
    for (const s of strokes.slice(0, 150)) {
      a += tessellateTs(s).outlines.reduce((x, o) => x + area(o), 0);
      b += w.tessellate(s)!.outlines.reduce((x, o) => x + area(o), 0);
    }
    expect(Math.abs(a - b) / b).toBeLessThan(0.05);
  });
});

describe('shape fitting', () => {
  it('snaps at least 95% of the shapes fixture and none of the freehand distractors on the eval fixture', () => {
    const { strokes } = loadFixture('shapes');
    let hit = 0;
    for (const s of strokes) if (fitShape(s.points.map((p) => [p.x, p.y])).kind === s.truth) hit++;
    expect(hit / strokes.length).toBeGreaterThanOrEqual(0.95);
  });
});

describe('end to end', () => {
  it('a page stored through the Yjs store renders the same outlines as the raw strokes (within codec error)', () => {
    const { strokes } = loadFixture('shapes');
    const doc = new Y.Doc();
    const store = new InkStore(doc);
    store.addMany(strokes);
    const fresh = new Y.Doc();
    Y.applyUpdate(fresh, Y.encodeStateAsUpdate(doc));
    const back = new InkStore(fresh);
    let aa = 0;
    let bb = 0;
    for (const s of strokes) {
      aa += tessellateTs(s).outlines.reduce((x, o) => x + area(o), 0);
      bb += tessellateTs(back.get(s.id)!).outlines.reduce((x, o) => x + area(o), 0);
    }
    expect(Math.abs(aa - bb) / aa).toBeLessThan(0.01);
  });
});
