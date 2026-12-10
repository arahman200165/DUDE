// diag: per ribbon, how many strokes recovered, whether start/end match original (using the generator's own geometry)
import { readFileSync } from 'node:fs'; import { openPdf, pageItems, classify, outlineToStrokes } from './recover-lib.mjs';
const { pdfjs, doc } = await openPdf(readFileSync(process.argv[2])); const page = await doc.getPage(1); const vp = page.getViewport({ scale: 1 });
const { items } = pageItems(pdfjs, await page.getOperatorList(), vp.transform);
const set = JSON.parse(readFileSync(process.argv[3], 'utf8')); let maxX = 0, minX = 1e9, minY = 1e9; for (const s of set.strokes) for (const p of s.points) { maxX = Math.max(maxX, p.x); minX = Math.min(minX, p.x); minY = Math.min(minY, p.y); }
const k = Math.min(500 / (maxX - minX), 0.5); const orig = set.strokes.map((s) => s.points.map((p) => [56 + (p.x - minX) * k, 72 + (p.y - minY) * k]));
let sameDir = 0, revDir = 0, multi = 0, tot = 0; const lines = [];
items.filter((it) => classify(it, { w: vp.width, h: vp.height }) === 'pen').forEach((it, i) => {
  const st = outlineToStrokes(it); const o = orig[i]; if (!o) return; tot++; const d = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const s0 = st[0]; const fwd = d(s0[0], o[0]) + d(s0.at(-1), o.at(-1)), rev = d(s0[0], o.at(-1)) + d(s0.at(-1), o[0]);
  if (st.length > 1) multi++; if (fwd <= rev) sameDir++; else revDir++; lines.push(`${i}:${st.length}${fwd <= rev ? '' : 'R'}${Math.round(Math.min(fwd, rev))}`);
});
console.log({ tot, sameDir, revDir, multiFragment: multi }); console.log(lines.join(' '));
process.exit(0);
