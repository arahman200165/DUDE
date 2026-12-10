// Shape-fitting feasibility: hit rate per class on fixtures/shapes-eval.json (40 per class + 40 freehand distractors),
// plus a tolerance sweep and the confusion matrix. Writes out/shape-fit.json.
import { writeFileSync } from 'node:fs';
import { loadFixture } from './src/fixture.ts';
import { fitShape } from './src/shape-fit.ts';

const SET = process.argv[2] ?? 'shapes-eval';
const { strokes } = loadFixture(SET);
const classes = ['line', 'rectangle', 'ellipse', 'triangle', 'arrow', 'freehand'];
const truthOf = (s) => (s.truth.startsWith('freehand') ? 'freehand' : s.truth);
const out = { n: strokes.length, sweep: [] };
for (const tol of [0.5, 0.75, 1, 1.5, 2, 3]) {
  const conf = Object.fromEntries(classes.map((c) => [c, Object.fromEntries([...classes, 'none'].map((k) => [k, 0]))]));
  let ms = 0;
  const misses = [];
  for (const s of strokes) {
    const t0 = performance.now();
    const r = fitShape(s.points.map((p) => [p.x, p.y]), { tol });
    ms += performance.now() - t0;
    const truth = truthOf(s);
    const got = r.kind ?? (truth === 'freehand' ? 'freehand' : 'none');
    conf[truth][r.kind ?? (truth === 'freehand' ? 'freehand' : 'none')]++;
    if (tol === 1 && got !== truth) misses.push({ id: s.id, truth: s.truth, got: r.kind, errors: Object.fromEntries(Object.entries(r.errors).map(([k, v]) => [k, +v.toFixed(4)])) });
  }
  const perClass = {};
  for (const c of classes) { const tot = Object.values(conf[c]).reduce((a, b) => a + b, 0); perClass[c] = { total: tot, hit: conf[c][c], rate: +(conf[c][c] / tot).toFixed(3) }; }
  const shapes = classes.filter((c) => c !== 'freehand');
  const hit = shapes.reduce((a, c) => a + perClass[c].hit, 0);
  const tot = shapes.reduce((a, c) => a + perClass[c].total, 0);
  const wrong = shapes.reduce((a, c) => a + classes.filter((k) => k !== c && k !== 'freehand' && k !== 'none').reduce((b, k) => b + conf[c][k], 0), 0);
  const fp = tot ? classes.filter((k) => k !== 'freehand' && k !== 'none').reduce((a, k) => a + conf.freehand[k], 0) : 0;
  const row = { tol, shapeHitRate: +(hit / tot).toFixed(3), wrongShape: wrong, freehandFalseSnaps: fp, freehandTotal: perClass.freehand.total, perClass, msPerStroke: +(ms / strokes.length).toFixed(2), confusion: conf };
  out.sweep.push(row);
  if (tol === 1) out.misses = misses;
  console.log(`tol ${String(tol).padEnd(4)} hit ${(row.shapeHitRate * 100).toFixed(1)}%  wrong-shape ${wrong}  freehand false snaps ${fp}/${perClass.freehand.total}  ` + shapes.map((c) => `${c} ${perClass[c].hit}/${perClass[c].total}`).join(' ') + `  ${row.msPerStroke} ms/stroke`);
}
writeFileSync(`out/shape-fit-${SET}.json`, JSON.stringify(out, null, 1));
const at1 = out.sweep.find((r) => r.tol === 1);
console.log('\nconfusion at tol 1 (rows truth, cols fit):'); for (const c of classes) console.log(c.padEnd(10), JSON.stringify(at1.confusion[c]));
console.log('\nfirst misses:'); for (const m of out.misses.slice(0, 14)) console.log(JSON.stringify(m));
