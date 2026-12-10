// node samsung/recover-one.mjs <pdf> [--scale 3] [--start first|leftmost] [--png out.png]   -> writes samsung/out/<name>.strokes.json, prints counts
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'; import { basename } from 'node:path';
import { openPdf, recoverPage, toInkJson } from './recover-lib.mjs';
const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : d; };
const file = process.argv[2]; const scale = +arg('scale', 3); const startRule = arg('start', 'first');
const { pdfjs, doc } = await openPdf(readFileSync(file)); mkdirSync('samsung/out', { recursive: true });
const t0 = performance.now(); const all = [];
for (let n = 1; n <= doc.numPages; n++) { const page = await doc.getPage(n); const vp = page.getViewport({ scale: 1 }); const ops = await page.getOperatorList(); const r = recoverPage(pdfjs, ops, vp, { startRule }); all.push(r.strokes); console.log(JSON.stringify({ page: n, ...r, strokes: r.strokes.length, points: r.strokes.reduce((s, x) => s + x.length, 0) })); }
const name = basename(file, '.pdf'); writeFileSync(`samsung/out/${name}.strokes.json`, JSON.stringify(toInkJson(all.flat(), scale)));
console.log('recovery ms', (performance.now() - t0).toFixed(0)); process.exit(0);
