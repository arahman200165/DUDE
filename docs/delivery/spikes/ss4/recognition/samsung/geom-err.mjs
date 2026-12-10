// mean/max distance of recovered strokes' points to the nearest ORIGINAL pen point, and coverage of original points by recovered ones (generator geometry)
import { readFileSync } from 'node:fs'; import { openPdf, recoverPage } from './recover-lib.mjs';
const [pdf, setf] = [process.argv[2], process.argv[3]]; const { pdfjs, doc } = await openPdf(readFileSync(pdf)); const page = await doc.getPage(1);
const r = recoverPage(pdfjs, await page.getOperatorList(), page.getViewport({ scale: 1 }), {});
const set = JSON.parse(readFileSync(setf, 'utf8')); let maxX = 0, minX = 1e9, minY = 1e9; for (const s of set.strokes) for (const p of s.points) { maxX = Math.max(maxX, p.x); minX = Math.min(minX, p.x); minY = Math.min(minY, p.y); }
const k = Math.min(500 / (maxX - minX), 0.5); const orig = set.strokes.flatMap((s) => s.points.map((p) => [56 + (p.x - minX) * k, 72 + (p.y - minY) * k]));
const rec = r.strokes.flat(); const nn = (a, B) => Math.min(...B.map((b) => Math.hypot(a[0] - b[0], a[1] - b[1])));
const d1 = rec.map((p) => nn(p, orig)), d2 = orig.filter((_, i) => i % 5 === 0).map((p) => nn(p, rec));
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
console.log(JSON.stringify({ recPoints: rec.length, meanRecToOrigPt: +mean(d1).toFixed(2), maxRecToOrigPt: +Math.max(...d1).toFixed(1), meanOrigToRecPt: +mean(d2).toFixed(2), origNotCovered_gt3pt: d2.filter((d) => d > 3).length + '/' + d2.length }));
process.exit(0);
