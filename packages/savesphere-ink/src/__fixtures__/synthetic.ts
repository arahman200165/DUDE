/** Seeded synthetic strokes for tests: glyph-like parametric curves driven through the pen simulator. No font data. */
import { Rng } from './rng.js';
import { DEFAULT_STYLE, simulateStroke, type Vec, type WriterStyle } from './pen-sim.js';
import { genShape, type ShapeLabel } from './shapes-gen.js';
import type { InkPoint, Stroke } from '../types.js';

/** A handwriting-like page: `count` strokes laid out on lines of small curves (loops, arcs, ticks). */
export function syntheticPage(seed: number, count: number, opt: { width?: number; lineHeight?: number; style?: Partial<WriterStyle>; pressureScale?: number } = {}): Stroke[] {
  const rng = new Rng(seed);
  const width = opt.width ?? 700;
  const lineHeight = opt.lineHeight ?? 40;
  const style: WriterStyle = { ...DEFAULT_STYLE, ...opt.style };
  const out: Stroke[] = [];
  let x = 40;
  let y = 60;
  let clock = 0;
  for (let i = 0; i < count; i++) {
    const w = rng.range(8, 22);
    const h = rng.range(14, 30);
    const kind = rng.int(0, 3);
    const ctrl: Vec[] = [];
    if (kind === 0) for (let k = 0; k <= 10; k++) ctrl.push([x + (w / 2) * (1 + Math.cos((k / 10) * Math.PI * 2 + 3)), y - (h / 2) * (1 + Math.sin((k / 10) * Math.PI * 2 + 3))]);
    else if (kind === 1) for (let k = 0; k <= 6; k++) ctrl.push([x + (w * k) / 6, y - h * 0.5 - Math.sin((k / 6) * Math.PI * 2) * h * 0.4]);
    else if (kind === 2) ctrl.push([x, y - h], [x + w * 0.3, y - h * 0.4], [x + w * 0.6, y]);
    else for (let k = 0; k <= 8; k++) ctrl.push([x + w * (k / 8) + Math.sin(k * 1.7) * 2, y - h * (0.2 + 0.8 * Math.abs(Math.sin(k * 0.9)))]);
    const points = simulateStroke(ctrl, style, rng.fork(i), { smooth: true, pressureScale: opt.pressureScale });
    out.push({ id: `s${i}`, tool: 'pen', brush: 'pressure-pen', size: 2.4, color: 'auto', startTime: Math.round(clock), points });
    clock += (points[points.length - 1]?.t ?? 0) + rng.int(30, 200);
    x += w + rng.range(4, 14);
    if (x > width) {
      x = 40;
      y += lineHeight;
    }
  }
  return out;
}

/** One stroke with `n` points along a smooth curve (for the point-limit and split tests); times advance 4 ms per point. */
export function longStroke(n: number, seed = 1): Stroke {
  const rng = new Rng(seed);
  const points: InkPoint[] = [];
  for (let i = 0; i < n; i++) {
    const a = i * 0.01;
    points.push({
      x: 300 + 250 * Math.cos(a) + i * 0.02,
      y: 300 + 250 * Math.sin(a * 1.3),
      t: i * 4,
      pressure: 0.3 + 0.4 * Math.abs(Math.sin(a)) + rng.range(0, 0.02),
      tilt: 0.7,
      orientation: 3.9,
    });
  }
  return { id: 'long', tool: 'pen', brush: 'pressure-pen', size: 2.4, color: 'auto', startTime: 1000, points };
}

export interface LabelledShape {
  label: ShapeLabel;
  kind: string;
  points: InkPoint[];
}

/** `perClass` hand-drawn shapes of each class plus `distractors` freehand curves, in a seeded set. */
export function syntheticShapes(seed: number, perClass: number, distractors = 0): LabelledShape[] {
  const rng = new Rng(seed);
  const out: LabelledShape[] = [];
  const labels: ShapeLabel[] = ['line', 'rectangle', 'ellipse', 'triangle', 'arrow'];
  for (const label of labels) {
    for (let i = 0; i < perClass; i++) {
      const g = genShape(label, rng.range(150, 600), rng.range(150, 600), rng.range(110, 260), DEFAULT_STYLE, rng.fork(out.length));
      out.push({ label, kind: g.kind, points: g.points });
    }
  }
  for (let i = 0; i < distractors; i++) {
    const g = genShape('freehand', rng.range(150, 600), rng.range(150, 600), rng.range(110, 260), DEFAULT_STYLE, rng.fork(1000 + i));
    out.push({ label: 'freehand', kind: g.kind, points: g.points });
  }
  return out;
}
