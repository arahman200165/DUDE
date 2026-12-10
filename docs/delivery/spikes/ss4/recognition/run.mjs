// Runs recognizer-spike.exe over the corpus and stores one JSON per sample under results/<engine-dir>/.
//   node run.mjs [--exe build/recognizer-spike.exe] [--reps 3] [--out results/interactive] [--only substring]
// Ink: the two ink APIs run in SEPARATE processes (both in one process crashed intermittently, see RESULTS_A.md).
// Each sample is run `reps` times; wall time is the process wall clock (start + engine creation + recognition);
// the stored JSON is the first run's stdout plus {wallMs:[...], wallMedianMs}.
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));
const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : d; };
const exe = resolve(here, arg('exe', 'build/recognizer-spike.exe'));
const reps = +arg('reps', 3);
const outDir = resolve(here, arg('out', 'results/interactive'));
const only = arg('only', '');
const extra = arg('extra', '').split(' ').filter(Boolean); // extra args appended to every helper call, e.g. --extra "--scale 2"
const median = a => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
function runOne(args) {
  const walls = []; let first = null;
  for (let i = 0; i < reps; i++) {
    const t = process.hrtime.bigint();
    const r = spawnSync(exe, args, { encoding: 'utf8', maxBuffer: 64 << 20, timeout: 120000 });
    walls.push(Number(process.hrtime.bigint() - t) / 1e6);
    if (i === 0) { try { first = JSON.parse(r.stdout); } catch { first = { ok: false, error: 'unparseable output', stdout: (r.stdout || '').slice(0, 500), stderr: (r.stderr || '').slice(0, 500) }; } first.exitCode = r.status; }
  }
  return { ...first, wallMs: walls.map(w => +w.toFixed(1)), wallMedianMs: +median(walls).toFixed(1) };
}
const groups = [
  ['ocr', ['printed', 'photo', 'handwriting-img', 'strokes-png'], /\.(png|jpg)$/, f => ['ocr', f, ...extra]],
  ['ink-analyzer', ['strokes'], /\.json$/, f => ['ink', f, '--mode', 'analyzer']],
  ['ink-recognizer', ['strokes'], /\.json$/, f => ['ink', f, '--mode', 'recognizer']],
];
mkdirSync(outDir, { recursive: true });
for (const [engine, dirs, re, mk] of groups) {
  mkdirSync(join(outDir, engine), { recursive: true });
  for (const d of dirs) {
    for (const f of readdirSync(join(here, 'corpus', d)).filter(n => re.test(n) && n.includes(only))) {
      const res = runOne(mk(join(here, 'corpus', d, f)));
      const name = f.replace(/\.[^.]+$/, '');
      writeFileSync(join(outDir, engine, name + '.json'), JSON.stringify(res, null, 1));
      console.log(engine.padEnd(4), name.padEnd(34), res.ok ? 'ok' : 'FAIL ' + (res.error || ''), 'wall', res.wallMedianMs + ' ms');
    }
  }
}
