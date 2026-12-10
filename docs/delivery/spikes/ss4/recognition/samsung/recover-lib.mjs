// Vector ink recovery from a PDF page (PD-231): pdf.js operator list -> pen paths -> strokes.
//  - stroked paths ("S"): the path IS the stroke (flattened);
//  - filled paths ("f"): a closed outline of a pen stroke: rasterised, thinned (Zhang-Suen) and traced into a centreline, start = the skeleton end nearest the path's first point;
//  - not ink: page-sized background fills, template rules (long straight hairlines, pale colours), clip-only paths, images.
// Pure JS, no canvas. Output coordinates are page points with a top-left origin.
const SUB = { moveTo: 0, lineTo: 1, curveTo: 2, quadTo: 3, close: 4 };
const hexToRgb = (h) => { const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(h)); return m ? [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)] : [0, 0, 0]; };
const mulT = (m, n) => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
const apply = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

/** Flattened subpaths [{pts:[[x,y]..], closed}] of one constructPath data array, in user space. */
function subpaths(data) {
  const out = []; let cur = null; let i = 0; let cx = 0, cy = 0;
  const flat = Array.isArray(data) && data.length && ArrayBuffer.isView(data[0]) ? data[0] : data;
  while (i < flat.length) {
    const op = flat[i++];
    if (op === SUB.moveTo) { cx = flat[i++]; cy = flat[i++]; cur = { pts: [[cx, cy]], closed: false }; out.push(cur); }
    else if (op === SUB.lineTo) { cx = flat[i++]; cy = flat[i++]; (cur ??= (out.push({ pts: [], closed: false }), out.at(-1))).pts.push([cx, cy]); }
    else if (op === SUB.curveTo) { const x1 = flat[i++], y1 = flat[i++], x2 = flat[i++], y2 = flat[i++], x3 = flat[i++], y3 = flat[i++]; for (let k = 1; k <= 8; k++) { const t = k / 8, u = 1 - t; cur.pts.push([u * u * u * cx + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3, u * u * u * cy + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3]); } cx = x3; cy = y3; }
    else if (op === SUB.quadTo) { const x1 = flat[i++], y1 = flat[i++], x2 = flat[i++], y2 = flat[i++]; for (let k = 1; k <= 6; k++) { const t = k / 6, u = 1 - t; cur.pts.push([u * u * cx + 2 * u * t * x1 + t * t * x2, u * u * cy + 2 * u * t * y1 + t * t * y2]); } cx = x2; cy = y2; }
    else if (op === SUB.close) { if (cur) cur.closed = true; }
    else break; // unknown opcode: stop (cannot resync)
  }
  return out.filter((s) => s.pts.length >= 1);
}

/** Walks a page's operator list and returns paint items in page space. */
export function pageItems(pdfjs, ops, vpTransform) {
  const OPS = pdfjs.OPS; const FILL = new Set([OPS.fill, OPS.eoFill, OPS.fillStroke, OPS.eoFillStroke, OPS.closeFillStroke, OPS.closeEOFillStroke]);
  const STROKE = new Set([OPS.stroke, OPS.closeStroke, OPS.fillStroke, OPS.eoFillStroke, OPS.closeFillStroke, OPS.closeEOFillStroke]);
  let ctm = vpTransform.slice(); const stack = []; let fill = [0, 0, 0], stroke = [0, 0, 0], lw = 1; const items = []; const counts = { constructPath: 0, images: 0, clips: 0, other: 0 };
  let pending = null; // path under construction for the legacy (non-combined) path ops
  for (let n = 0; n < ops.fnArray.length; n++) {
    const fn = ops.fnArray[n], a = ops.argsArray[n];
    if (fn === OPS.save) stack.push({ ctm: ctm.slice(), fill, stroke, lw });
    else if (fn === OPS.restore) { const s = stack.pop(); if (s) ({ ctm, fill, stroke, lw } = s); }
    else if (fn === OPS.transform) ctm = mulT(ctm, a);
    else if (fn === OPS.setFillRGBColor) fill = hexToRgb(a[0]);
    else if (fn === OPS.setStrokeRGBColor) stroke = hexToRgb(a[0]);
    else if (fn === OPS.setLineWidth) lw = a[0];
    else if (fn === OPS.paintImageXObject || fn === OPS.paintInlineImageXObject || fn === OPS.paintImageMaskXObject || fn === OPS.paintImageXObjectRepeat || fn === OPS.paintJpegXObject) counts.images++;
    else if (fn === OPS.constructPath) {
      counts.constructPath++; const paint = a[0]; const subs = subpaths(a[1]);
      const sub = subs.map((s) => ({ closed: s.closed, pts: s.pts.map(([x, y]) => apply(ctm, x, y)) }));
      const scale = Math.sqrt(Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2]));
      if (FILL.has(paint)) items.push({ kind: 'fill', subs: sub, color: fill, order: n });
      if (STROKE.has(paint)) items.push({ kind: 'stroke', subs: sub, color: stroke, width: lw * scale, order: n });
      if (paint === OPS.clip || paint === OPS.eoClip || paint === OPS.endPath) counts.clips++;
    } else counts.other++;
  }
  return { items, counts };
}

const bboxOf = (subs) => { let a = 1e9, b = 1e9, c = -1e9, d = -1e9; for (const s of subs) for (const [x, y] of s.pts) { a = Math.min(a, x); b = Math.min(b, y); c = Math.max(c, x); d = Math.max(d, y); } return [a, b, c, d]; };
const luma = ([r, g, b]) => (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;

/** Pen / not pen. reasons: background, template-rule, pale. */
export function classify(item, page) {
  const [a, b, c, d] = bboxOf(item.subs); const w = c - a, h = d - b;
  if (item.kind === 'fill' && w >= 0.85 * page.w && h >= 0.85 * page.h) return 'background';
  if (item.kind === 'fill' && luma(item.color) > 0.97) return 'background'; // white fill: paper or eraser
  if (item.kind === 'stroke') {
    const straight = item.subs.every((s) => { if (s.pts.length < 2) return false; const [x0, y0] = s.pts[0], [x1, y1] = s.pts.at(-1); const L = Math.hypot(x1 - x0, y1 - y0) || 1; return s.pts.every(([x, y]) => Math.abs((x - x0) * (y1 - y0) - (y - y0) * (x1 - x0)) / L < 0.3); });
    if (straight && Math.max(w, h) >= 0.3 * Math.min(page.w, page.h) && Math.min(w, h) < 1) return 'template-rule';
    if (luma(item.color) > 0.72 && item.width < 1.5) return 'pale';
  }
  if (item.kind === 'fill' && luma(item.color) > 0.8) return 'pale';
  return 'pen';
}

// ---- raster: nonzero polygon fill, Zhang-Suen thinning, tracing -------------------------------------------------
function rasterize(subs, x0, y0, s, W, H) {
  const m = new Uint8Array(W * H);
  const edges = []; for (const sp of subs) { const p = sp.pts; for (let i = 0; i < p.length; i++) { const A = p[i], B = p[(i + 1) % p.length]; if (A[1] !== B[1]) edges.push([(A[0] - x0) * s, (A[1] - y0) * s, (B[0] - x0) * s, (B[1] - y0) * s]); } }
  for (let y = 0; y < H; y++) {
    const yc = y + 0.5; const xs = [];
    for (const [ax, ay, bx, by] of edges) { if ((ay <= yc) !== (by <= yc)) xs.push([ax + (yc - ay) / (by - ay) * (bx - ax), by > ay ? 1 : -1]); }
    xs.sort((p, q) => p[0] - q[0]); let wind = 0;
    for (let i = 0; i < xs.length - 1; i++) { wind += xs[i][1]; if (wind !== 0) { const xa = Math.max(0, Math.round(xs[i][0])), xb = Math.min(W, Math.round(xs[i + 1][0])); for (let x = xa; x < xb; x++) m[y * W + x] = 1; } }
  }
  return m;
}
function thin(m, W, H) { // Zhang-Suen
  const idx = (x, y) => y * W + x; let changed = true; let guard = 0;
  while (changed && guard++ < 200) {
    changed = false;
    for (let pass = 0; pass < 2; pass++) {
      const del = [];
      for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
        if (!m[idx(x, y)]) continue;
        const p2 = m[idx(x, y - 1)], p3 = m[idx(x + 1, y - 1)], p4 = m[idx(x + 1, y)], p5 = m[idx(x + 1, y + 1)], p6 = m[idx(x, y + 1)], p7 = m[idx(x - 1, y + 1)], p8 = m[idx(x - 1, y)], p9 = m[idx(x - 1, y - 1)];
        const B = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9; if (B < 2 || B > 6) continue;
        const A = (!p2 && p3) + (!p3 && p4) + (!p4 && p5) + (!p5 && p6) + (!p6 && p7) + (!p7 && p8) + (!p8 && p9) + (!p9 && p2); if (A !== 1) continue;
        if (pass === 0 ? (p2 * p4 * p6 === 0 && p4 * p6 * p8 === 0) : (p2 * p4 * p8 === 0 && p2 * p6 * p8 === 0)) del.push(idx(x, y));
      }
      if (del.length) { changed = true; for (const i of del) m[i] = 0; }
    }
  }
}
const N8 = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
function traceSkeleton(m, W, H, startHint, minLen) {
  const visited = new Uint8Array(W * H); const strokes = [];
  const jz = new Uint8Array(W * H); // junction zone: pixels within 3 px of a pixel with 3+ skeleton neighbours; a crossing is passed twice by a self-crossing stroke
  { const jc = []; for (let i = 0; i < m.length; i++) if (m[i]) { const x = i % W, y = (i / W) | 0; let d = 0; for (const [dx, dy] of N8) { const xx = x + dx, yy = y + dy; if (xx >= 0 && yy >= 0 && xx < W && yy < H && m[yy * W + xx]) d++; } if (d >= 3) jc.push([x, y]); }
    const R = +(process.env.JZ_R ?? 3); for (const [x, y] of jc) for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) { const xx = x + dx, yy = y + dy; if (xx >= 0 && yy >= 0 && xx < W && yy < H && m[yy * W + xx]) jz[yy * W + xx] = 1; } }
  const passes = new Uint8Array(W * H);
  const px = []; for (let i = 0; i < m.length; i++) if (m[i]) px.push(i);
  const deg = (i) => { const x = i % W, y = (i / W) | 0; let d = 0; for (const [dx, dy] of N8) { const xx = x + dx, yy = y + dy; if (xx >= 0 && yy >= 0 && xx < W && yy < H && m[yy * W + xx]) d++; } return d; };
  let remaining = px.length; let first = true;
  while (remaining > minLen) {
    const cand = px.filter((i) => !visited[i]); if (!cand.length) break;
    const ends = cand.filter((i) => deg(i) <= 1); const pool = ends.length ? ends : cand;
    const [hx, hy] = first ? startHint : [(cand[0] % W), ((cand[0] / W) | 0)];
    let s = pool[0], best = 1e18; for (const i of pool) { const d = (i % W - hx) ** 2 + (((i / W) | 0) - hy) ** 2; if (d < best) { best = d; s = i; } }
    first = false; const path = [s]; visited[s] = 1;
    for (;;) {
      const cur = path.at(-1), x = cur % W, y = (cur / W) | 0; let hxv = 0, hyv = 0;
      if (path.length > 6) { const b = path[path.length - 6]; hxv = x - (b % W); hyv = y - ((b / W) | 0); }
      let pick = -1, score = -1e9;
      for (const [dx, dy] of N8) { const xx = x + dx, yy = y + dy; if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue; const j = yy * W + xx; if (!m[j]) continue; if (visited[j] && !(jz[j] && passes[j] < 2 && (hxv || hyv) && (dx * hxv + dy * hyv) / Math.hypot(hxv, hyv) / Math.hypot(dx, dy) > +(process.env.JZ_ALIGN ?? 0.85))) continue; const sc = (hxv || hyv) ? (dx * hxv + dy * hyv) / Math.hypot(hxv, hyv) / Math.hypot(dx, dy) : -(dx !== 0 && dy !== 0 ? 0.1 : 0); if (sc > score) { score = sc; pick = j; } }
      if (pick < 0) break;
      if (path.length > 4 * (W + H)) break; passes[pick]++;
      if (!jz[pick]) for (const [dx, dy] of N8) { const xx = x + dx, yy = y + dy; if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue; const j = yy * W + xx; if (m[j] && !visited[j] && j !== pick) { const px2 = pick % W, py2 = (pick / W) | 0; if (Math.abs(xx - px2) <= 1 && Math.abs(yy - py2) <= 1) visited[j] = 1; } }
      visited[pick] = 1; path.push(pick);
    }
    remaining = 0; for (const i of px) if (!visited[i]) remaining++;
    if (path.length >= Math.min(minLen, 3)) strokes.push(path.map((i) => [i % W, (i / W) | 0]));
    if (strokes.length > 50) break;
  }
  return strokes;
}
/** A fragment whose two ends both touch the main path close together is the loop of a self-crossing stroke: the pen drew it as part of ONE stroke, so splice it in at the crossing. */
function mergeLoops(strokes, tol) {
  if (strokes.length < 2) return strokes; const main = strokes[0].slice(); const rest = [];
  const near = (pt) => { let bi = -1, bd = 1e18; main.forEach((q, i) => { const d = Math.hypot(q[0] - pt[0], q[1] - pt[1]); if (d < bd) { bd = d; bi = i; } }); return [bi, Math.sqrt(bd)]; };
  for (const f of strokes.slice(1)) {
    const [ks, ds] = near(f[0]), [ke, de] = near(f.at(-1));
    if (ds <= tol * 2 && de <= tol * 2 && Math.abs(ks - ke) <= Math.max(6, f.length / 2)) { const at = Math.round((ks + ke) / 2); main.splice(at, 0, ...(ks <= ke ? f : f.slice().reverse())); } else rest.push(f);
  }
  return [main, ...rest];
}
const smooth = (p, k = 2) => p.map((_, i) => { if (i === 0 || i === p.length - 1) return p[i]; let sx = 0, sy = 0, c = 0; for (let j = Math.max(0, i - k); j <= Math.min(p.length - 1, i + k); j++) { sx += p[j][0]; sy += p[j][1]; c++; } return [sx / c, sy / c]; });
function resample(p, d) {
  if (p.length < 2) return p; const out = [p[0]]; let acc = 0; for (let i = 1; i < p.length; i++) { let [ax, ay] = p[i - 1]; const [bx, by] = p[i]; let seg = Math.hypot(bx - ax, by - ay); while (acc + seg >= d) { const t = (d - acc) / seg; ax += (bx - ax) * t; ay += (by - ay) * t; out.push([ax, ay]); seg = Math.hypot(bx - ax, by - ay); acc = 0; } acc += seg; }
  if (Math.hypot(out.at(-1)[0] - p.at(-1)[0], out.at(-1)[1] - p.at(-1)[1]) > d * 0.3) out.push(p.at(-1)); return out;
}

/**
 * Centreline of an offset-style outline, no raster: if the closed outline is [edge A forward, cap, edge B backward, cap] with the same number of vertices on both edges, then
 * vertex k pairs with vertex (S - k) mod n for ONE constant S. S is found by search (the S with the smallest median pair distance); the pairs' midpoints from tip to tip are the pen path,
 * with self-crossing loops intact. Returns null when no S gives a consistent narrow ribbon (a different outline structure), and the caller falls back to the raster skeleton.
 */
export function pairCentreline(item, wEst) {
  let pv = item.subs[0].pts; if (item.subs.length !== 1 || pv.length < 12) return null;
  if (Math.hypot(pv[0][0] - pv.at(-1)[0], pv[0][1] - pv.at(-1)[1]) < 1e-6) pv = pv.slice(0, -1); const n = pv.length;
  // coarse search on 32 sampled vertices, then exact median cost for the best candidates (and their neighbours)
  const med = (S, ks) => { const d = []; for (const k of ks) { const q = pv[((S - k) % n + n) % n]; d.push(Math.hypot(pv[k][0] - q[0], pv[k][1] - q[1])); } d.sort((x, y) => x - y); return d[d.length >> 1]; };
  const sample = Array.from({ length: Math.min(n, 32) }, (_, i) => Math.floor(i * n / Math.min(n, 32))); const all = Array.from({ length: n }, (_, i) => i);
  const coarse = []; for (let S = 0; S < n; S++) coarse.push([med(S, sample), S]); coarse.sort((x, y) => x[0] - y[0]);
  let bestS = -1, bestC = 1e18; const tried = new Set();
  for (const [, S0] of coarse.slice(0, 6)) for (let dS = -2; dS <= 2; dS++) { const S = ((S0 + dS) % n + n) % n; if (tried.has(S)) continue; tried.add(S); const c = med(S, all); if (c < bestC) { bestC = c; bestS = S; } }
  const typical = coarse[coarse.length >> 1][0];
  if (bestC > Math.max(3, 2.5 * wEst) || typical < 1.5 * bestC) return null;
  const t1 = bestS >> 1, t2 = t1 + (n >> 1); const mids = [];
  for (let k = t1; k <= t2; k++) { const a = pv[k % n], b = pv[(((bestS - k) % n) + n) % n]; mids.push([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]); }
  const cyc = (i) => { i = ((i % n) + n) % n; return Math.min(i, n - i); };
  return cyc(t2) < cyc(t1) ? mids.reverse() : mids;
}

/** Centreline strokes (page points) of one filled outline item. opts.startRule: 'first' (nearest the first path point) or 'leftmost'. */
export function outlineToStrokes(item, opts = {}) {
  const [a, b, c, d] = bboxOf(item.subs); const w = c - a, h = d - b; if (w <= 0 && h <= 0) return [];
  // stroke width estimate from area / half perimeter (shoelace area of the first subpath, perimeter of all)
  let A = 0, P = 0; for (const sp of item.subs) { const p = sp.pts; for (let i = 0; i < p.length; i++) { const u = p[i], v = p[(i + 1) % p.length]; A += (u[0] * v[1] - v[0] * u[1]) / 2; P += Math.hypot(v[0] - u[0], v[1] - u[1]); } }
  A = Math.abs(A); const width = Math.max(0.2, P > 0 ? 2 * A / (P / 1) / 1 : 0.5); // ~ stroke width in points (A / (P/2))
  if (opts.method !== 'skeleton') {
    const mids = pairCentreline(item, A / Math.max(1e-6, P / 2));
    if (mids) { const out = resample(smooth(mids, 2), opts.step ?? 1.0); if (out.length >= 2) { if (opts.stats) opts.stats.paired++; return [out]; } }
    if (opts.method === 'pair') return [];
  }
  if (opts.stats) opts.stats.skeleton++;
  const s = Math.min(14, Math.max(2, 7 / Math.max(0.3, A / Math.max(1e-6, P / 2)))); const pad = 3;
  const W = Math.ceil(w * s) + 2 * pad, H = Math.ceil(h * s) + 2 * pad; if (W * H > 40e6) return [];
  const x0 = a - pad / s, y0 = b - pad / s; const m = rasterize(item.subs, x0, y0, s, W, H); thin(m, W, H);
  const first = item.subs[0].pts[0]; const hint = opts.startRule === 'leftmost' ? [0, H / 2] : [(first[0] - x0) * s, (first[1] - y0) * s];
  let strokes = traceSkeleton(m, W, H, hint, Math.round(2.5 * 7));
  strokes = mergeLoops(strokes, 4);
  if (!strokes.length) { // a dot: no skeleton path survived
    return [[[(a + c) / 2, (b + d) / 2], [(a + c) / 2 + 0.2, (b + d) / 2]]];
  }
  const wPt = A / Math.max(1e-6, P / 2); const arc = (q) => q.reduce((t, v, i) => i ? t + Math.hypot(v[0] - q[i - 1][0], v[1] - q[i - 1][1]) : 0, 0);
  const out = strokes.map((p) => resample(smooth(p.map(([x, y]) => [x / s + x0, y / s + y0]), 2), opts.step ?? 1.0));
  if (opts.startRule !== 'none' && out.length && item.subs[0].pts.length > 8) { // direction: an outline path starts at the pen-down end, so the tip nearer vertex index 0 (cyclically) is the start
    const pv = item.subs[0].pts, n = pv.length; const idxOf = (pt) => { let bi = 0, bd = 1e18; pv.forEach((q, i) => { const d = (q[0] - pt[0]) ** 2 + (q[1] - pt[1]) ** 2; if (d < bd) { bd = d; bi = i; } }); return bi; };
    const cyc = (i) => Math.min(i, n - i); const m0 = out[0];
    if (opts.startRule === 'leftmost' ? m0[0][0] > m0.at(-1)[0] : cyc(idxOf(m0.at(-1))) < cyc(idxOf(m0[0]))) out[0] = m0.slice().reverse();
  }
  const keep = out.filter((q) => arc(q) >= Math.max(1.5, 2.5 * wPt)); // spurs left by thinning are not strokes
  return keep.length ? keep : [out.sort((p, q) => arc(q) - arc(p))[0]];
}

/** Everything for one page. Returns counts (never content) and strokes. */
export function recoverPage(pdfjs, ops, vp, opts = {}) {
  const page = { w: vp.width, h: vp.height }; const { items, counts } = pageItems(pdfjs, ops, vp.transform);
  const skipped = { background: 0, 'template-rule': 0, pale: 0 }; const strokes = []; let penPaths = 0, fillPaths = 0, strokePaths = 0;
  for (const it of items) {
    const cls = classify(it, page); if (cls !== 'pen') { skipped[cls]++; continue; }
    penPaths++;
    if (it.kind === 'stroke') { strokePaths++; for (const sp of it.subs) if (sp.pts.length >= 2) strokes.push(resample(sp.pts, 1.0)); else if (sp.pts.length === 1) strokes.push([sp.pts[0], [sp.pts[0][0] + 0.2, sp.pts[0][1]]]); }
    else { fillPaths++; for (const st of outlineToStrokes(it, opts)) strokes.push(st); }
  }
  return { width: page.w, height: page.h, counts, paintItems: items.length, penPaths, fillPaths, strokePaths, skipped, strokes };
}

/** Strokes -> the part-A helper's `ink` input. scale: points -> px (the recognizer was characterised on px strokes of about 30 to 60 px letter height). */
export function toInkJson(strokes, scale = 3) {
  let t = 0; return { unit: 'px', strokes: strokes.map((st) => { t += 150; return { points: st.map(([x, y]) => ({ x: +(x * scale).toFixed(2), y: +(y * scale).toFixed(2), p: 0.5, t: +(t += 7.5).toFixed(1) })) }; }) };
}
export async function openPdf(bytes) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs'); globalThis.pdfjsWorker ??= await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
  const log = console.warn; console.warn = () => {};
  const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), disableFontFace: true, useSystemFonts: false, useWorkerFetch: false, enableXfa: false, verbosity: 0 }).promise;
  console.warn = log; return { pdfjs, doc };
}
