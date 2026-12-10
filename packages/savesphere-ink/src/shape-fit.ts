/**
 * Shape fitting (PD-223): least-squares fits of a line, rectangle, ellipse, triangle and arrow to a stroke.
 * Errors are normalised by the stroke's bounding-box diagonal D. A fit is accepted when its error is under its threshold
 * (scaled by `tol`); the lowest accepted error wins; otherwise the stroke stays freehand (kind null).
 * `snapStroke` turns an accepted fit into a stroke whose points are the fitted outline, with the `shape` hint.
 */
import type { InkPoint, ShapeKind, Stroke, Vec } from './types.js';

export interface FitOptions {
  /** Multiplier on all thresholds (1 = defaults). */
  tol: number;
}

export interface FitResult {
  kind: ShapeKind | null;
  /** The fitted outline of `kind` (closed shapes repeat the first vertex), absent for freehand. */
  geometry?: Vec[];
  /** Normalised error of every candidate that could be evaluated. */
  errors: Partial<Record<ShapeKind, number>>;
}

const dist = (a: Vec, b: Vec): number => Math.hypot(a[0] - b[0], a[1] - b[1]);

function pathLength(p: Vec[]): number {
  let l = 0;
  for (let i = 1; i < p.length; i++) l += dist(p[i - 1]!, p[i]!);
  return l;
}

export function resample(p: Vec[], n: number): Vec[] {
  const L = pathLength(p);
  if (L === 0) return [p[0]!];
  const step = L / (n - 1);
  const out: Vec[] = [p[0]!];
  let acc = 0;
  let need = step;
  for (let i = 1; i < p.length; i++) {
    let a = p[i - 1]!;
    const b = p[i]!;
    let seg = dist(a, b);
    while (seg > 0 && acc + seg >= need) {
      const u = (need - acc) / seg;
      const q: Vec = [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u];
      out.push(q);
      a = q;
      seg = dist(a, b);
      acc = 0;
      need = step;
    }
    acc += seg;
  }
  while (out.length < n) out.push(p[p.length - 1]!);
  return out.slice(0, n);
}

function bboxDiag(p: Vec[]): number {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const [x, y] of p) {
    x0 = Math.min(x0, x);
    y0 = Math.min(y0, y);
    x1 = Math.max(x1, x);
    y1 = Math.max(y1, y);
  }
  return Math.hypot(x1 - x0, y1 - y0);
}

const rms = (d: number[]) => Math.sqrt(d.reduce((a, v) => a + v * v, 0) / Math.max(1, d.length));

function distToSegment(p: Vec, a: Vec, b: Vec): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const l2 = dx * dx + dy * dy;
  const u = l2 === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2));
  return Math.hypot(p[0] - (a[0] + u * dx), p[1] - (a[1] + u * dy));
}
function distToPolygon(p: Vec, poly: Vec[], closed: boolean): number {
  let d = Infinity;
  const n = poly.length;
  for (let i = 0; i < (closed ? n : n - 1); i++) d = Math.min(d, distToSegment(p, poly[i]!, poly[(i + 1) % n]!));
  return d;
}
/** 95th percentile distance from sampled outline points to the stroke (the stroke must cover the whole shape). */
function coverage(outline: Vec[], stroke: Vec[]): number {
  const d = outline.map((q) => {
    let m = Infinity;
    for (const s of stroke) m = Math.min(m, dist(q, s));
    return m;
  });
  d.sort((a, b) => a - b);
  return d[Math.floor(d.length * 0.95)]!;
}
function sampleOutline(poly: Vec[], closed: boolean, per = 6): Vec[] {
  const out: Vec[] = [];
  const n = poly.length;
  for (let i = 0; i < (closed ? n : n - 1); i++) {
    const a = poly[i]!;
    const b = poly[(i + 1) % n]!;
    const k = Math.max(2, Math.ceil(dist(a, b) / per));
    for (let j = 0; j < k; j++) out.push([a[0] + ((b[0] - a[0]) * j) / k, a[1] + ((b[1] - a[1]) * j) / k]);
  }
  return out;
}

// ---------- line (total least squares) ----------
function fitLine(p: Vec[], D: number): { err: number; geometry: Vec[] } | undefined {
  const n = p.length;
  let cx = 0;
  let cy = 0;
  for (const [x, y] of p) {
    cx += x;
    cy += y;
  }
  cx /= n;
  cy /= n;
  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  for (const [x, y] of p) {
    sxx += (x - cx) ** 2;
    syy += (y - cy) ** 2;
    sxy += (x - cx) * (y - cy);
  }
  const th = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  const nx = -Math.sin(th);
  const ny = Math.cos(th);
  const d = p.map(([x, y]) => (x - cx) * nx + (y - cy) * ny);
  // a line must also be a one-way path (path length close to the chord)
  const chord = dist(p[0]!, p[n - 1]!);
  const detour = pathLength(p) / Math.max(chord, 1e-9);
  if (detour > 1.2) return undefined;
  // the endpoints are the stroke's first and last points projected onto the fitted line
  const tx = Math.cos(th);
  const ty = Math.sin(th);
  const project = (q: Vec): Vec => {
    const u = (q[0] - cx) * tx + (q[1] - cy) * ty;
    return [cx + u * tx, cy + u * ty];
  };
  return { err: rms(d) / D, geometry: [project(p[0]!), project(p[n - 1]!)] };
}

// ---------- ellipse (Nelder-Mead on the radial residual) ----------
function nelderMead(f: (x: number[]) => number, x0: number[], scale: number[], iters = 400): number[] {
  const n = x0.length;
  let simplex: { x: number[]; v: number }[] = [{ x: x0.slice(), v: f(x0) }];
  for (let i = 0; i < n; i++) {
    const x = x0.slice();
    x[i] += scale[i]!;
    simplex.push({ x, v: f(x) });
  }
  for (let it = 0; it < iters; it++) {
    simplex.sort((a, b) => a.v - b.v);
    const best = simplex[0]!;
    const worst = simplex[n]!;
    if (Math.abs(worst.v - best.v) < 1e-12) break;
    const c = new Array<number>(n).fill(0);
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) c[j]! += simplex[i]!.x[j]! / n;
    const along = (t: number) => c.map((cj, j) => cj + t * (worst.x[j]! - cj));
    const xr = along(-1);
    const fr = f(xr);
    if (fr < best.v) {
      const xe = along(-2);
      const fe = f(xe);
      simplex[n] = fe < fr ? { x: xe, v: fe } : { x: xr, v: fr };
    } else if (fr < simplex[n - 1]!.v) simplex[n] = { x: xr, v: fr };
    else {
      const xc = along(fr < worst.v ? -0.5 : 0.5);
      const fc = f(xc);
      if (fc < Math.min(fr, worst.v)) simplex[n] = { x: xc, v: fc };
      else simplex = simplex.map((s, i) => (i === 0 ? s : { x: s.x.map((v, j) => best.x[j]! + 0.5 * (v - best.x[j]!)), v: NaN })).map((s) => (Number.isNaN(s.v) ? { x: s.x, v: f(s.x) } : s));
    }
  }
  simplex.sort((a, b) => a.v - b.v);
  return simplex[0]!.x;
}

function ellipseResiduals(p: Vec[], [cx, cy, a, b, th]: number[]): number[] {
  const c = Math.cos(th!);
  const s = Math.sin(th!);
  return p.map(([x, y]) => {
    const dx = x - cx!;
    const dy = y - cy!;
    const u = dx * c + dy * s;
    const v = -dx * s + dy * c;
    const r = Math.hypot(u / Math.abs(a!), v / Math.abs(b!));
    const len = Math.hypot(u, v);
    return r < 1e-9 ? Math.max(Math.abs(a!), Math.abs(b!)) : len - len / r;
  });
}

function fitEllipse(p: Vec[], D: number): { err: number; outline: Vec[] } {
  const n = p.length;
  let cx = 0;
  let cy = 0;
  for (const [x, y] of p) {
    cx += x;
    cy += y;
  }
  cx /= n;
  cy /= n;
  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  for (const [x, y] of p) {
    sxx += (x - cx) ** 2;
    syy += (y - cy) ** 2;
    sxy += (x - cx) * (y - cy);
  }
  const th0 = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  const ext = (th: number) => {
    let mu = 0;
    let mv = 0;
    for (const [x, y] of p) {
      mu = Math.max(mu, Math.abs((x - cx) * Math.cos(th) + (y - cy) * Math.sin(th)));
      mv = Math.max(mv, Math.abs(-(x - cx) * Math.sin(th) + (y - cy) * Math.cos(th)));
    }
    return [mu, mv] as const;
  };
  let best: number[] | undefined;
  let bestV = Infinity;
  for (const th of [th0, th0 + Math.PI / 4, th0 + Math.PI / 2, 0]) {
    const [a0, b0] = ext(th);
    const f = (x: number[]) => {
      if (x[2]! < 1 || x[3]! < 1) return 1e12;
      const r = ellipseResiduals(p, x);
      return r.reduce((s, v) => s + v * v, 0) / n;
    };
    const x = nelderMead(f, [cx, cy, a0, b0, th], [D * 0.05, D * 0.05, D * 0.05, D * 0.05, 0.2]);
    const v = f(x);
    if (v < bestV) {
      bestV = v;
      best = x;
    }
  }
  const [ex, ey, a, b, th] = best!;
  const outline: Vec[] = [];
  for (let i = 0; i < 72; i++) {
    const t = (i / 72) * Math.PI * 2;
    const u = Math.abs(a!) * Math.cos(t);
    const v = Math.abs(b!) * Math.sin(t);
    outline.push([ex! + u * Math.cos(th!) - v * Math.sin(th!), ey! + u * Math.sin(th!) + v * Math.cos(th!)]);
  }
  return { err: Math.sqrt(bestV) / D, outline };
}

// ---------- rectangle (oriented box, LSQ edges) ----------
function fitRectangle(p: Vec[], D: number): { err: number; outline: Vec[] } {
  let best = { err: Infinity, outline: [] as Vec[] };
  const evalTheta = (th: number) => {
    const c = Math.cos(th);
    const s = Math.sin(th);
    const q = p.map(([x, y]) => [x * c + y * s, -x * s + y * c] as Vec);
    let x0 = Infinity;
    let x1 = -Infinity;
    let y0 = Infinity;
    let y1 = -Infinity;
    for (const [u, v] of q) {
      x0 = Math.min(x0, u);
      x1 = Math.max(x1, u);
      y0 = Math.min(y0, v);
      y1 = Math.max(y1, v);
    }
    // LSQ edge positions: assign each point to its nearest edge and move the edge to the mean of its points
    for (let it = 0; it < 3; it++) {
      const sums = [0, 0, 0, 0];
      const cnt = [0, 0, 0, 0];
      for (const [u, v] of q) {
        const d = [Math.abs(u - x0), Math.abs(u - x1), Math.abs(v - y0), Math.abs(v - y1)];
        const k = d.indexOf(Math.min(...d));
        sums[k]! += k < 2 ? u : v;
        cnt[k]!++;
      }
      if (cnt[0]) x0 = sums[0]! / cnt[0]!;
      if (cnt[1]) x1 = sums[1]! / cnt[1]!;
      if (cnt[2]) y0 = sums[2]! / cnt[2]!;
      if (cnt[3]) y1 = sums[3]! / cnt[3]!;
    }
    const resid = q.map(([u, v]) => {
      const inside = u >= x0 && u <= x1 && v >= y0 && v <= y1;
      const dEdge = Math.min(Math.abs(u - x0), Math.abs(u - x1), Math.abs(v - y0), Math.abs(v - y1));
      if (inside) return dEdge;
      const dx = Math.max(x0 - u, 0, u - x1);
      const dy = Math.max(y0 - v, 0, v - y1);
      return Math.hypot(dx, dy);
    });
    const err = rms(resid) / D;
    if (err < best.err) {
      const corners: Vec[] = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
      best = { err, outline: corners.map(([u, v]) => [u * c - v * s, u * s + v * c] as Vec) };
    }
  };
  for (let d = 0; d < 90; d += 3) evalTheta((d * Math.PI) / 180);
  const th0 = Math.atan2(best.outline[1]![1] - best.outline[0]![1], best.outline[1]![0] - best.outline[0]![0]);
  for (let d = -3; d <= 3; d += 0.5) evalTheta(th0 + (d * Math.PI) / 180);
  return best;
}

// ---------- polygon simplification (RDP) used by triangle and arrow ----------
function rdp(p: Vec[], eps: number): Vec[] {
  if (p.length < 3) return p.slice();
  let idx = 0;
  let dmax = 0;
  for (let i = 1; i < p.length - 1; i++) {
    const d = distToSegment(p[i]!, p[0]!, p[p.length - 1]!);
    if (d > dmax) {
      dmax = d;
      idx = i;
    }
  }
  if (dmax <= eps) return [p[0]!, p[p.length - 1]!];
  const l = rdp(p.slice(0, idx + 1), eps);
  const r = rdp(p.slice(idx), eps);
  return [...l.slice(0, -1), ...r];
}

function lineThrough(pts: Vec[]): { c: Vec; d: Vec } {
  let cx = 0;
  let cy = 0;
  for (const [x, y] of pts) {
    cx += x;
    cy += y;
  }
  cx /= pts.length;
  cy /= pts.length;
  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  for (const [x, y] of pts) {
    sxx += (x - cx) ** 2;
    syy += (y - cy) ** 2;
    sxy += (x - cx) * (y - cy);
  }
  const th = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  return { c: [cx, cy], d: [Math.cos(th), Math.sin(th)] };
}
function intersect(l1: { c: Vec; d: Vec }, l2: { c: Vec; d: Vec }): Vec | undefined {
  const det = l1.d[0] * -l2.d[1] + l1.d[1] * l2.d[0];
  if (Math.abs(det) < 1e-6) return undefined;
  const bx = l2.c[0] - l1.c[0];
  const by = l2.c[1] - l1.c[1];
  const t = (bx * -l2.d[1] + by * l2.d[0]) / det;
  return [l1.c[0] + t * l1.d[0], l1.c[1] + t * l1.d[1]];
}

// ---------- triangle ----------
function fitTriangle(p: Vec[], D: number): { err: number; outline: Vec[] } | undefined {
  // start at the point farthest from the centroid (a corner, for a triangle)
  let cx = 0;
  let cy = 0;
  for (const [x, y] of p) {
    cx += x;
    cy += y;
  }
  cx /= p.length;
  cy /= p.length;
  let s = 0;
  for (let i = 1; i < p.length; i++) if (Math.hypot(p[i]![0] - cx, p[i]![1] - cy) > Math.hypot(p[s]![0] - cx, p[s]![1] - cy)) s = i;
  const rot = [...p.slice(s), ...p.slice(0, s), p[s]!];
  let verts: Vec[] = [];
  for (const f of [0.02, 0.035, 0.05, 0.07, 0.1, 0.14, 0.2]) {
    verts = rdp(rot, f * D);
    if (verts.length - 1 <= 3) break;
  }
  if (verts.length - 1 !== 3) return undefined;
  let tri: Vec[] = verts.slice(0, 3);
  for (let it = 0; it < 4; it++) {
    const groups: Vec[][] = [[], [], []];
    for (const q of p) {
      let bi = 0;
      let bd = Infinity;
      for (let i = 0; i < 3; i++) {
        const d = distToSegment(q, tri[i]!, tri[(i + 1) % 3]!);
        if (d < bd) {
          bd = d;
          bi = i;
        }
      }
      groups[bi]!.push(q);
    }
    if (groups.some((g) => g.length < 3)) break;
    const lines = groups.map(lineThrough);
    const nt: Vec[] = [];
    for (let i = 0; i < 3; i++) {
      const v = intersect(lines[(i + 2) % 3]!, lines[i]!);
      if (!v) return undefined;
      nt.push(v);
    }
    tri = nt;
  }
  const resid = p.map((q) => distToPolygon(q, tri, true));
  return { err: rms(resid) / D, outline: tri };
}

// ---------- arrow: a long shaft plus a short two-winged head near one end ----------
function fitArrow(p: Vec[], D: number): { err: number; geometry: Vec[] } | undefined {
  for (const f of [0.02, 0.03, 0.045]) {
    const r = fitArrowAt(p, D, f);
    if (r !== undefined) return r;
  }
  return undefined;
}
function fitArrowAt(p: Vec[], D: number, f: number): { err: number; geometry: Vec[] } | undefined {
  const poly = rdp(p, f * D);
  if (poly.length < 4) return undefined;
  for (const reversed of [false, true]) {
    const q = reversed ? poly.slice().reverse() : poly;
    const shaft0 = q[0]!;
    const tip = q[1]!;
    const shaftLen = dist(shaft0, tip);
    const total = pathLength(q);
    if (shaftLen < 0.5 * total || shaftLen < 0.45 * D) continue;
    const ax = (tip[0] - shaft0[0]) / shaftLen;
    const ay = (tip[1] - shaft0[1]) / shaftLen;
    // head points: everything after the tip
    const head = q.slice(2);
    let left = false;
    let right = false;
    let leftWing: Vec | undefined;
    let rightWing: Vec | undefined;
    let ok = head.length >= 2;
    for (const h of head) {
      const back = -((h[0] - tip[0]) * ax + (h[1] - tip[1]) * ay);
      const lat = -(h[0] - tip[0]) * ay + (h[1] - tip[1]) * ax;
      const len = Math.hypot(h[0] - tip[0], h[1] - tip[1]);
      if (len < 0.09 * shaftLen) continue; // the tip itself (the retrace back to the tip)
      const ang = Math.atan2(Math.abs(lat), Math.max(back, 1e-9));
      if (back <= 0 || len > 0.5 * shaftLen || ang < (10 * Math.PI) / 180 || ang > (70 * Math.PI) / 180) ok = false;
      if (lat > 0) {
        left = true;
        leftWing ??= h;
      } else {
        right = true;
        rightWing ??= h;
      }
    }
    if (!ok || !left || !right) continue;
    // shaft points: those of the stroke before the head starts, measured against the shaft line
    const shaftPts = p.filter((pt) => ((pt[0] - shaft0[0]) * ax + (pt[1] - shaft0[1]) * ay) < shaftLen * 0.92 && dist(pt, tip) > 0.3 * shaftLen);
    if (shaftPts.length < 5) continue;
    const res = shaftPts.map((pt) => Math.abs(-(pt[0] - shaft0[0]) * ay + (pt[1] - shaft0[1]) * ax));
    return { err: rms(res) / D, geometry: [shaft0, tip, leftWing!, tip, rightWing!] };
  }
  return undefined;
}

// ---------- decision ----------
// Calibrated on the synthetic eval set (true-class max error: line 0.009, rectangle 0.012, ellipse 0.005, triangle 0.009, arrow 0.004 p90;
// nearest distractor: hexagon 0.016 as an ellipse) with about 1.5-2x margin. Real hands need a recalibration pass on device (owed).
const THRESH: Record<ShapeKind, number> = { line: 0.015, rectangle: 0.02, ellipse: 0.01, triangle: 0.02, arrow: 0.015 };

export function fitShape(raw: Vec[], opt: FitOptions = { tol: 1 }): FitResult {
  const errors: Partial<Record<ShapeKind, number>> = {};
  const geometry: Partial<Record<ShapeKind, Vec[]>> = {};
  const D = bboxDiag(raw);
  if (raw.length < 5 || D < 12) return { kind: null, errors };
  const p = resample(raw, 96);
  const L = pathLength(p);
  const gap = dist(p[0]!, p[p.length - 1]!);
  const closed = gap < 0.22 * D && L > 2.2 * D * 0.7;
  const line = fitLine(p, D);
  if (line) {
    errors.line = line.err;
    geometry.line = line.geometry;
  }
  const close = (poly: Vec[]): Vec[] => [...poly, poly[0]!];
  if (closed) {
    const e = fitEllipse(p, D);
    // a full turn: the outline must be covered by the stroke
    errors.ellipse = coverage(e.outline, p) / D > 0.08 ? Infinity : e.err;
    geometry.ellipse = close(e.outline);
    const r = fitRectangle(p, D);
    errors.rectangle = coverage(sampleOutline(r.outline, true), p) / D > 0.08 ? Infinity : r.err;
    geometry.rectangle = close(r.outline);
    const t = fitTriangle(p, D);
    if (t) {
      errors.triangle = coverage(sampleOutline(t.outline, true), p) / D > 0.08 ? Infinity : t.err;
      geometry.triangle = close(t.outline);
    }
  } else {
    const a = fitArrow(raw.length > 40 ? resample(raw, 160) : raw, D);
    if (a) {
      errors.arrow = a.err;
      geometry.arrow = a.geometry;
    }
  }
  let kind: ShapeKind | null = null;
  let best = Infinity;
  for (const k of Object.keys(errors) as ShapeKind[]) {
    const e = errors[k]!;
    if (e <= THRESH[k] * opt.tol && e < best) {
      best = e;
      kind = k;
    }
  }
  return kind ? { kind, geometry: geometry[kind], errors } : { kind, errors };
}

/** The distance between points on a snapped shape's outline. */
const SNAP_SPACING = 6;

export interface SnapResult {
  shape: ShapeKind;
  points: InkPoint[];
}

/** Sample a polyline at most `spacing` apart, keeping every vertex. */
function densifyPolyline(poly: readonly Vec[], spacing: number): Vec[] {
  const out: Vec[] = [poly[0]!];
  for (let i = 1; i < poly.length; i++) {
    const a = poly[i - 1]!;
    const b = poly[i]!;
    const k = Math.max(1, Math.ceil(dist(a, b) / spacing));
    for (let j = 1; j <= k; j++) out.push([a[0] + ((b[0] - a[0]) * j) / k, a[1] + ((b[1] - a[1]) * j) / k]);
  }
  return out;
}

/**
 * Fit a stroke and, when it matches a shape, return the points of the fitted outline: pressure, tilt and orientation are the
 * stroke's means and time is spread over the stroke's duration in proportion to the path length. Returns undefined when the
 * stroke stays freehand. Store the result as a stroke with its `shape` hint.
 */
export function snapStroke(stroke: Pick<Stroke, 'points'>, opt: FitOptions = { tol: 1 }): SnapResult | undefined {
  const pts = stroke.points;
  const fit = fitShape(pts.map((p) => [p.x, p.y] as Vec), opt);
  if (!fit.kind || !fit.geometry) return undefined;
  const path = densifyPolyline(fit.geometry, SNAP_SPACING);
  const mean = (f: (p: InkPoint) => number): number => pts.reduce((a, p) => a + f(p), 0) / pts.length;
  const pressure = mean((p) => p.pressure);
  const tilt = mean((p) => p.tilt);
  const orientation = mean((p) => p.orientation);
  const duration = pts[pts.length - 1]!.t - pts[0]!.t;
  const total = pathLength(path) || 1;
  let acc = 0;
  const points = path.map((q, i): InkPoint => {
    if (i > 0) acc += dist(path[i - 1]!, q);
    return { x: q[0], y: q[1], t: Math.round((duration * acc) / total), pressure, tilt, orientation };
  });
  return { shape: fit.kind, points };
}
