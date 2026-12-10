// Fallback path of PD-231: a page whose vector recovery fails goes to OCR as a rendered image. Renders each synthetic Samsung PDF at 300 DPI (pdf.js + @napi-rs/canvas),
// then OCRs it with Windows.Media.Ocr (part-A helper) and Tesseract (fast model, pool shape).  node samsung/render-ocr.mjs [--only substr]
import { createRequire } from 'node:module'; import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs'; import { spawnSync } from 'node:child_process'; import { resolve } from 'node:path';
import { runJob } from '../tess/pool-sim.mjs';
const require = createRequire(import.meta.url); const { load, renderPage } = require('../pdf/render-page.cjs');
const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : ''; const exe = resolve('build/recognizer-spike.exe');
mkdirSync('pdf-render/samsung', { recursive: true }); for (const d of ['results/samsung-img-win/ocr', 'results/samsung-img-tess/ocr']) mkdirSync(d, { recursive: true });
for (const f of readdirSync('samsung/pdfs').filter((n) => n.endsWith('.pdf') && n.includes(only))) {
  const name = f.replace(/\.pdf$/, ''); const { doc, task } = await load(readFileSync(`samsung/pdfs/${f}`)); const r = await renderPage(doc, 1, { dpi: 300, format: 'png' }); await task.destroy();
  const png = resolve(`pdf-render/samsung/${name}.png`); writeFileSync(png, r.buf);
  const w = spawnSync(exe, ['ocr', png], { encoding: 'utf8', maxBuffer: 64 << 20 }); let wj; try { wj = JSON.parse(w.stdout); } catch { wj = { ok: false }; }
  writeFileSync(`results/samsung-img-win/ocr/${name}.json`, JSON.stringify({ ...wj, wallMedianMs: 0 }));
  const t = await runJob({ requests: [{ id: 1, path: png, model: 'fast' }], heapMb: 256 }); const tj = t.results[0] ?? { ok: false };
  writeFileSync(`results/samsung-img-tess/ocr/${name}.json`, JSON.stringify({ ...tj, timingMs: { recognize: tj.recognizeMs }, wallMedianMs: t.wallMs }));
  console.log(name.padEnd(42), r.width + 'x' + r.height, 'render', r.renderMs.toFixed(0), 'win', wj.ok === false ? 'FAIL' : 'ok', 'tess', tj.ok ? 'ok ' + tj.recognizeMs.toFixed(0) + 'ms rss ' + tj.peakRssMB : 'FAIL');
}
process.exit(0);
