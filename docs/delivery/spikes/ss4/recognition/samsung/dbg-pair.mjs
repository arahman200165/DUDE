import { readFileSync } from 'node:fs'; import { openPdf, pageItems } from './recover-lib.mjs';
const { pdfjs, doc } = await openPdf(readFileSync(process.argv[2])); const page = await doc.getPage(1); const { items } = pageItems(pdfjs, await page.getOperatorList(), page.getViewport({ scale: 1 }).transform);
items.slice(0, 40).forEach((it, i) => { const pv = it.subs[0].pts; const n = pv.length; let bestS = -1, bestC = 1e18; const costs = []; for (let S = 0; S < n; S++) { const d = []; for (let k = 0; k < n; k++) { const q = pv[((S - k) % n + n) % n]; d.push(Math.hypot(pv[k][0] - q[0], pv[k][1] - q[1])); } d.sort((a, b) => a - b); const c = d[n >> 1]; costs.push(c); if (c < bestC) { bestC = c; bestS = S; } } const sorted = costs.slice().sort((a, b) => a - b);
  console.log(i, 'subs', it.subs.length, 'n', n, 'bestS', bestS, 'best', bestC.toFixed(2), 'typical', sorted[n >> 1].toFixed(1)); });
process.exit(0);
