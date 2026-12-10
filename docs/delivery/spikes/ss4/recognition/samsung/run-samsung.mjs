// Recovery + recognition over samsung/pdfs: node samsung/run-samsung.mjs [--scale 3] [--start first] [--out results/samsung] [--only substr] [--exe build/recognizer-spike.exe]
// Results are written in the part-A shape (<out>/ink-recognizer/<name>.json) so `node score.mjs <out>` scores them against corpus/samsung/<name>.txt.
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs'; import { spawnSync } from 'node:child_process'; import { resolve } from 'node:path';
import { openPdf, recoverPage, toInkJson } from './recover-lib.mjs';
const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : d; };
const scale = +arg('scale', 3), startRule = arg('start', 'first'), out = arg('out', 'results/samsung'), only = arg('only', ''), exe = resolve(arg('exe', 'build/recognizer-spike.exe')), mode = arg('mode', 'recognizer');
mkdirSync(`${out}/ink-${mode}`, { recursive: true }); mkdirSync('samsung/out', { recursive: true });
for (const f of readdirSync('samsung/pdfs').filter((n) => n.endsWith('.pdf') && n.includes(only))) {
  const name = f.replace(/\.pdf$/, ''); const { pdfjs, doc } = await openPdf(readFileSync(`samsung/pdfs/${f}`));
  const page = await doc.getPage(1); const t0 = performance.now(); const r = recoverPage(pdfjs, await page.getOperatorList(), page.getViewport({ scale: 1 }), { startRule, step: +arg('step', 1), method: arg('method', 'auto') }); const recoverMs = performance.now() - t0;
  const jp = resolve(`samsung/out/${name}.strokes.json`); writeFileSync(jp, JSON.stringify(toInkJson(r.strokes, scale)));
  const t1 = performance.now(); const p = spawnSync(exe, ['ink', jp, '--mode', mode], { encoding: 'utf8', maxBuffer: 64 << 20, timeout: 120000 }); const wall = performance.now() - t1;
  let j; try { j = JSON.parse(p.stdout); } catch { j = { ok: false, error: 'unparseable', stderr: (p.stderr || '').slice(0, 200) }; }
  writeFileSync(`${out}/ink-${mode}/${name}.json`, JSON.stringify({ ...j, exitCode: p.status, wallMedianMs: +wall.toFixed(0), recovery: { ms: +recoverMs.toFixed(0), paintItems: r.paintItems, penPaths: r.penPaths, fillPaths: r.fillPaths, strokePaths: r.strokePaths, skipped: r.skipped, strokes: r.strokes.length, points: r.strokes.reduce((s, x) => s + x.length, 0) } }, null, 1));
  console.log(name.padEnd(44), 'pen', r.penPaths, 'strokes', r.strokes.length, 'skipped', JSON.stringify(r.skipped), j.ok === false ? 'FAIL ' + j.error : mode + ' ' + JSON.stringify((j[mode] ?? j.recognizer ?? {}).text ?? '').slice(0, 50));
}
