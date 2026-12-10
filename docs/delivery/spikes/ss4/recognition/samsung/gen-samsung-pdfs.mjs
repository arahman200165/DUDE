// Synthetic "Samsung-like" handwritten-note PDFs from the part-A Hershey stroke sets (ground truth = the same .txt).
// ASSUMPTION (not verified against a real export, which this spike does not have): Samsung Notes exports a handwritten page with NO text layer
// and each pen stroke as vector path data. Three shapes are generated so recovery is not tuned to one:
//   filled       each stroke = ONE closed filled outline with pressure-dependent width (left edge as cubic Beziers, round caps, right edge back), no template
//   filled-ruled the same on a white page with a ruled-paper template (grey hairlines, a margin line) drawn as stroked paths: the recovery must not read them as ink
//   stroked      each stroke = a stroked polyline (constant width, round caps and joins), what a plain "draw path" exporter writes
// Letter page, strokes scaled to a 500 pt wide text block. Writes samsung/pdfs/*.pdf and corpus/samsung/<name>.txt.
import { readFileSync, writeFileSync, mkdirSync, readdirSync, copyFileSync } from 'node:fs';
import { buildPdf } from '../pdf/pdfkit.mjs';
mkdirSync('samsung/pdfs', { recursive: true }); mkdirSync('corpus/samsung', { recursive: true });
const f2 = (n) => (+n.toFixed(2)).toString();
const PW = 612, PH = 792;
function toPage(set) {
  let maxX = 0, minX = 1e9, minY = 1e9;
  for (const s of set.strokes) for (const p of s.points) { maxX = Math.max(maxX, p.x); minX = Math.min(minX, p.x); minY = Math.min(minY, p.y); }
  const k = Math.min(500 / (maxX - minX), 0.5);
  return set.strokes.map((s) => {
    const pts = []; let last = null;
    for (const p of s.points) { const q = { x: 56 + (p.x - minX) * k, y: PH - (72 + (p.y - minY) * k), p: p.p }; if (!last || Math.hypot(q.x - last.x, q.y - last.y) >= 0.9) { pts.push(q); last = q; } }
    if (pts.length === 1 || (pts.length < 2 && s.points.length)) { const q = pts[0]; pts.push({ x: q.x + 0.3, y: q.y, p: q.p }); }
    return pts;
  });
}
const wOf = (p) => 0.8 + 1.5 * p; // half-width*2 in pt, 0.8 to 2.3
function normals(pts) { return pts.map((_, i) => { const a = pts[Math.max(0, i - 2)], b = pts[Math.min(pts.length - 1, i + 2)]; const dx = b.x - a.x, dy = b.y - a.y, l = Math.hypot(dx, dy) || 1; return { nx: -dy / l, ny: dx / l, tx: dx / l, ty: dy / l }; }); }
function catmull(pts) { // -> cubic segments through pts
  let s = ''; for (let i = 0; i < pts.length - 1; i++) { const p0 = pts[Math.max(0, i - 1)], p1 = pts[i], p2 = pts[i + 1], p3 = pts[Math.min(pts.length - 1, i + 2)];
    s += `${f2(p1.x + (p2.x - p0.x) / 6)} ${f2(p1.y + (p2.y - p0.y) / 6)} ${f2(p2.x - (p3.x - p1.x) / 6)} ${f2(p2.y - (p3.y - p1.y) / 6)} ${f2(p2.x)} ${f2(p2.y)} c\n`; }
  return s;
}
function filledOutline(pts) {
  const n = normals(pts); const L = [], R = [];
  pts.forEach((p, i) => { const h = wOf(p.p) / 2; L.push({ x: p.x + n[i].nx * h, y: p.y + n[i].ny * h }); R.push({ x: p.x - n[i].nx * h, y: p.y - n[i].ny * h }); });
  R.reverse();
  const cap = (c, tx, ty, nx, ny, h) => { let s = ''; for (let k = 1; k <= 4; k++) { const a = Math.PI * k / 5; s += `${f2(c.x + nx * h * Math.cos(a) + tx * h * Math.sin(a))} ${f2(c.y + ny * h * Math.cos(a) + ty * h * Math.sin(a))} l\n`; } return s; };
  const e = pts.length - 1, hE = wOf(pts[e].p) / 2, hS = wOf(pts[0].p) / 2;
  let s = `${f2(L[0].x)} ${f2(L[0].y)} m\n` + catmull(L) + cap(pts[e], n[e].tx, n[e].ty, n[e].nx, n[e].ny, hE) + `${f2(R[0].x)} ${f2(R[0].y)} l\n` + catmull(R);
  s += cap(pts[0], -n[0].tx, -n[0].ty, -n[0].nx, -n[0].ny, hS); return s + 'h f\n';
}
const strokedPoly = (pts) => `${f2(pts[0].x)} ${f2(pts[0].y)} m\n` + pts.slice(1).map((p) => `${f2(p.x)} ${f2(p.y)} l\n`).join('') + 'S\n';
const template = () => { let s = '1 1 1 rg 0 0 612 792 re f\n0.78 0.82 0.9 RG 0.5 w\n'; for (let y = 740; y > 40; y -= 28) s += `40 ${y} m 572 ${y} l S\n`; s += '0.9 0.55 0.55 RG 0.8 w\n48 770 m 48 30 l S\n'; return s; };
const sets = readdirSync('corpus/strokes').filter((n) => n.endsWith('.json')).map((n) => n.replace(/\.json$/, ''));
let count = 0;
for (const id of sets) {
  const set = JSON.parse(readFileSync(`corpus/strokes/${id}.json`, 'utf8')); const strokes = toPage(set); const short = id.replace(/^stroke-/, '');
  for (const variant of ['filled', 'filled-ruled', 'stroked']) {
    let c = variant === 'filled-ruled' ? template() : '';
    if (variant === 'stroked') c += '0.06 0.09 0.35 RG 1.8 w 1 J 1 j\n'; else c += '0.06 0.09 0.35 rg\n';
    for (const pts of strokes) c += variant === 'stroked' ? strokedPoly(pts) : filledOutline(pts);
    const name = `samsung-${variant}-${short}`; writeFileSync(`samsung/pdfs/${name}.pdf`, buildPdf([{ w: PW, h: PH, content: c }])); copyFileSync(`corpus/strokes/${id}.txt`, `corpus/samsung/${name}.txt`); count++;
  }
}
console.log('wrote', count, 'PDFs');
