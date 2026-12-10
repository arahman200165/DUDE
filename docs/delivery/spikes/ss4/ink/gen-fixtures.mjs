// Stroke fixture generator. Deterministic (seeded). Usage: node gen-fixtures.mjs [--big]
//   fixtures/dense-page.json     one A4-ish page, ~25 lines of handwriting
//   fixtures/highlighter.json    14 lines of handwriting plus highlighter swipes and underlines
//   fixtures/shapes.json         40 hand-drawn shapes (8 per class) laid out for rendering
//   fixtures/shapes-eval.json    240 shapes (40 per class + 40 freehand distractors) for the fitting test
//   fixtures/big-note20.json     20 dense pages (gitignored, ~45 MB), only with --big (or when missing: generated on demand by consumers)
import { mkdirSync, writeFileSync } from 'node:fs';
import { Rng } from './src/rng.ts';
import { DEFAULT_STYLE, simulateStroke } from './src/pen-sim.ts';
import { A4_DENSE, randomText, writePage } from './src/text-gen.ts';
import { genShape } from './src/shapes-gen.ts';
import { flatten } from './src/types.ts';

mkdirSync(new URL('./fixtures/', import.meta.url), { recursive: true });
const ID_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const mkId = (rng) => Array.from({ length: 12 }, () => ID_CHARS[Math.floor(rng.next() * 62)]).join('');

function textStrokes(rng, page, layout, chars, startTime, style = DEFAULT_STYLE) {
  const text = randomText(rng, chars);
  const w = writePage(text, layout, rng, style, startTime);
  const strokes = w.strokes.map((s) => ({
    id: mkId(rng), tool: 'pen', brush: 'pressure-pen', size: 2.4, color: 'auto', startTime: s.startTime, page, pts: flatten(s.points),
  }));
  return { strokes, clock: w.clock, lines: w.linesWritten };
}

const out = (name, fx) => {
  const path = new URL(`./fixtures/${name}.json`, import.meta.url);
  writeFileSync(path, JSON.stringify(fx));
  const pts = fx.strokes.reduce((a, s) => a + s.pts.length / 6, 0);
  console.log(`${name}: ${fx.strokes.length} strokes, ${pts} points, ${(JSON.stringify(fx).length / 1e6).toFixed(2)} MB`);
};
const header = (name, seed, w, h, extra = {}) => ({ format: 'ss4-ink-fixture/1', name, seed, width: w, height: h, sampleHz: 240, pointOrder: ['x', 'y', 't', 'pressure', 'tilt', 'orientation'], ...extra });

// 1. dense page
{
  const rng = new Rng(20261210);
  const t = textStrokes(rng, 0, A4_DENSE, 1500, 1000);
  out('dense-page', { ...header('dense-page', 20261210, A4_DENSE.width, A4_DENSE.height), strokes: t.strokes });
}

// 2. highlighter page
{
  const rng = new Rng(777);
  const layout = { ...A4_DENSE, lineHeight: 58, lines: 14, scale: 1.25 };
  const t = textStrokes(rng, 0, layout, 520, 1000);
  const strokes = [...t.strokes];
  let clock = t.clock + 2000;
  const hl = (ctrl, smooth = true) => {
    const pts = simulateStroke(ctrl, { ...DEFAULT_STYLE, tremor: 0.5, jitter: 0.1, speed: 220 }, rng, { smooth, flatPressure: true, pressureScale: 1.1 });
    clock += rng.range(300, 900);
    strokes.push({ id: mkId(rng), tool: 'highlighter', brush: 'highlighter', size: 16, color: '#ffe600' + '66', startTime: Math.round(clock), page: 0, pts: flatten(pts) });
    clock += pts[pts.length - 1].t;
  };
  const lineMid = (l) => layout.marginTop + l * layout.lineHeight + layout.lineHeight / 2 + 4;
  for (let i = 0; i < 9; i++) {
    const l = rng.int(0, 12);
    const x0 = layout.marginLeft + rng.range(0, 260);
    const x1 = x0 + rng.range(90, 360);
    const y = lineMid(l);
    hl([[x0, y + rng.range(-2, 2)], [(x0 + x1) / 2, y + rng.range(-3, 3)], [x1, y + rng.range(-2, 2)]]);
  }
  // overlapping back-and-forth highlight (self-overlap test)
  {
    const l = 6; const y = lineMid(l); const x0 = layout.marginLeft + 40; const x1 = x0 + 300;
    hl([[x0, y], [x1, y + 2], [x1 + 8, y + 12], [x0 - 4, y + 10], [x0 - 6, y + 4], [x1 - 20, y + 3]]);
  }
  // pen underlines
  for (let i = 0; i < 3; i++) {
    const l = rng.int(0, 12);
    const x0 = layout.marginLeft + rng.range(0, 200);
    const x1 = x0 + rng.range(120, 300);
    const y = layout.marginTop + l * layout.lineHeight + layout.lineHeight - 6;
    const pts = simulateStroke([[x0, y], [(x0 + x1) / 2, y + rng.range(-3, 3)], [x1, y + rng.range(-2, 2)]], DEFAULT_STYLE, rng, { smooth: true });
    clock += rng.range(300, 800);
    strokes.push({ id: mkId(rng), tool: 'pen', brush: 'marker', size: 3, color: '#d32f2f', startTime: Math.round(clock), page: 0, pts: flatten(pts) });
    clock += pts[pts.length - 1].t;
  }
  out('highlighter', { ...header('highlighter', 777, layout.width, layout.height), strokes });
}

// 2b. heavy hand: pressure 0.85 mean so the pressure-pen size behaviours (pressure >= 0.8, direction, acceleration) are exercised
{
  const rng = new Rng(31337);
  const layout = { ...A4_DENSE, lineHeight: 58, lines: 10, scale: 1.25 };
  const t = textStrokes(rng, 0, layout, 300, 1000, { ...DEFAULT_STYLE, pressure: 0.86, speed: 420 });
  out('heavy-hand', { ...header('heavy-hand', 31337, layout.width, 640), strokes: t.strokes });
}

// 3/4. shapes
function shapesFixture(name, seed, perClass, freehand, cols, cell, maxSize) {
  const rng = new Rng(seed);
  const labels = ['line', 'rectangle', 'ellipse', 'triangle', 'arrow'];
  const list = [];
  for (const l of labels) for (let i = 0; i < perClass; i++) list.push(l);
  for (let i = 0; i < freehand; i++) list.push('freehand');
  // shuffle
  for (let i = list.length - 1; i > 0; i--) { const j = Math.floor(rng.next() * (i + 1)); [list[i], list[j]] = [list[j], list[i]]; }
  const rows = Math.ceil(list.length / cols);
  const strokes = [];
  let clock = 1000;
  list.forEach((label, i) => {
    const cx = (i % cols) * cell[0] + cell[0] / 2;
    const cy = Math.floor(i / cols) * cell[1] + cell[1] / 2;
    const s = genShape(label, cx, cy, maxSize, DEFAULT_STYLE, rng);
    clock += rng.range(400, 1500);
    strokes.push({ id: mkId(rng), tool: 'pen', brush: 'marker', size: 3, color: 'auto', startTime: Math.round(clock), page: 0, truth: label === 'freehand' ? 'freehand:' + s.kind : label, pts: flatten(s.points) });
    clock += s.points[s.points.length - 1].t;
  });
  out(name, { ...header(name, seed, cols * cell[0], rows * cell[1]), strokes });
}
shapesFixture('shapes', 4242, 8, 0, 5, [150, 150], 130);
shapesFixture('shapes-eval', 9001, 40, 40, 6, [170, 170], 150);
shapesFixture('shapes-val', 555, 25, 25, 6, [170, 170], 150); // held-out validation set (thresholds were tuned on shapes-eval only)

// 5. 20-page heavy note (big, gitignored)
if (process.argv.includes('--big')) {
  const rng = new Rng(1999);
  const strokes = [];
  let clock = 1000;
  for (let p = 0; p < 20; p++) {
    const t = textStrokes(rng, p, A4_DENSE, 1500, clock);
    strokes.push(...t.strokes);
    clock = t.clock + 5000;
  }
  out('big-note20', { ...header('big-note20', 1999, A4_DENSE.width, A4_DENSE.height, { pages: 20 }), strokes });
}
