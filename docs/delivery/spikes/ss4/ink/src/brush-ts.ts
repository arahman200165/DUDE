/**
 * TypeScript port of the androidx.ink stock brushes (google/ink `ink/brush/stock_brushes.cc`, kV1): marker, pressure pen, highlighter.
 * Tessellates a stroke's input points into outline polygons (nonzero fill). No dependencies.
 *
 * Ported behaviour (see stock_brushes.cc):
 *   input model   sliding window average, 20 ms window, upsampling period 1/180 s
 *   marker        circular tip, constant size
 *   pressure pen  circular tip; size multiplier = product of
 *                   - end taper: distance remaining 3 -> 0 brush sizes maps 1.0 -> 0.75
 *                   - direction Y: normalised direction y 0.45 -> 0.65 maps 1.0 -> 1.17, damped 25 ms
 *                   - lateral acceleration: -80 -> -230 cm/s^2 maps 1.0 -> 1.25, damped 25 ms
 *                   - stylus pressure: 0.8 -> 1.0 maps 1.0 -> 1.5, damped 30 ms
 *   highlighter   chisel tip: scale (0.25, 1.0), corner rounding 1.0 (ellipse), rotated 150 degrees; opacity +10 % at both ends (not ported)
 * Not ported: prediction fade-out (needs predicted inputs), noise, the mesh/anti-aliasing shader (we emit outlines, not triangle meshes).
 */
import type { InkPoint, Stroke } from './types.ts';
import type { Vec } from './pen-sim.ts';

export interface Modeled {
  x: number;
  y: number;
  t: number; // ms
  pressure: number;
}

const WINDOW_MS = 20;
const UPSAMPLE_MS = 1000 / 180;

/** Sliding-window position/pressure average with upsampling for gaps longer than the period. */
export function modelInputs(pts: InkPoint[]): Modeled[] {
  const n = pts.length;
  if (n === 0) return [];
  // upsample raw inputs first (linear), then window-average
  const raw: Modeled[] = [];
  for (let i = 0; i < n; i++) {
    const p = pts[i]!;
    if (i > 0) {
      const q = pts[i - 1]!;
      const gap = p.t - q.t;
      const k = Math.ceil(gap / UPSAMPLE_MS);
      for (let j = 1; j < k; j++) {
        const u = j / k;
        raw.push({ x: q.x + (p.x - q.x) * u, y: q.y + (p.y - q.y) * u, t: q.t + gap * u, pressure: q.pressure + (p.pressure - q.pressure) * u });
      }
    }
    raw.push({ x: p.x, y: p.y, t: p.t, pressure: p.pressure });
  }
  const out: Modeled[] = [];
  let lo = 0;
  let sx = 0;
  let sy = 0;
  let sp = 0;
  let cnt = 0;
  for (let i = 0; i < raw.length; i++) {
    const r = raw[i]!;
    sx += r.x;
    sy += r.y;
    sp += r.pressure;
    cnt++;
    while (raw[lo]!.t < r.t - WINDOW_MS) {
      sx -= raw[lo]!.x;
      sy -= raw[lo]!.y;
      sp -= raw[lo]!.pressure;
      cnt--;
      lo++;
    }
    out.push({ x: sx / cnt, y: sy / cnt, t: r.t, pressure: sp / cnt });
  }
  // pin the ends to the real first/last position (the window average would otherwise shorten the stroke)
  out[0]!.x = raw[0]!.x;
  out[0]!.y = raw[0]!.y;
  const last = out[out.length - 1]!;
  last.x = raw[raw.length - 1]!.x;
  last.y = raw[raw.length - 1]!.y;
  return out;
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
const lerpRange = (v: number, a: number, b: number) => clamp01((v - a) / (b - a)); // a may be > b (reversed ranges)

class Damper {
  private v: number | undefined;
  private readonly tau: number;
  constructor(tau: number) {
    this.tau = tau;
  }
  step(x: number, dtSec: number): number {
    if (this.v === undefined) this.v = x;
    else this.v += (x - this.v) * (1 - Math.exp(-dtSec / this.tau));
    return this.v;
  }
}

/** Per-point diameter multiplier of the pressure pen (kV1). `accelSign` flips the lateral acceleration convention (see RESULTS_A). */
export function pressurePenMultipliers(m: Modeled[], size: number, unitCm: number, accelSign = 1): number[] {
  const n = m.length;
  const out = new Array<number>(n).fill(1);
  if (n < 2) return out;
  // cumulative distance
  const dist = new Float64Array(n);
  for (let i = 1; i < n; i++) dist[i] = dist[i - 1]! + Math.hypot(m[i]!.x - m[i - 1]!.x, m[i]!.y - m[i - 1]!.y);
  const total = dist[n - 1]!;
  const dDir = new Damper(0.025);
  const dAcc = new Damper(0.025);
  const dPr = new Damper(0.03);
  let prevVx = 0;
  let prevVy = 0;
  let prevDirX = 0;
  let prevDirY = 0;
  for (let i = 0; i < n; i++) {
    const a = m[Math.max(0, i - 1)]!;
    const b = m[i]!;
    const dt = Math.max(1e-4, (b.t - a.t) / 1000);
    let vx = i > 0 ? (b.x - a.x) / dt : 0;
    let vy = i > 0 ? (b.y - a.y) / dt : 0;
    const sp = Math.hypot(vx, vy);
    let dirX = prevDirX;
    let dirY = prevDirY;
    if (sp > 1e-6) {
      dirX = vx / sp;
      dirY = vy / sp;
    }
    // lateral acceleration, cm/s^2: component of dv/dt perpendicular to the direction of travel
    let lat = 0;
    if (i > 1) {
      const ax = ((vx - prevVx) / dt) * unitCm;
      const ay = ((vy - prevVy) / dt) * unitCm;
      lat = accelSign * (ax * -dirY + ay * dirX);
    }
    prevVx = vx;
    prevVy = vy;
    prevDirX = dirX;
    prevDirY = dirY;
    const remaining = (total - dist[i]!) / size;
    const taper = 1 - 0.25 * (1 - lerpRange(remaining, 0, 3)); // remaining 3 -> 1.0, 0 -> 0.75
    const dirMul = 1 + 0.17 * dDir.step(lerpRange(dirY, 0.45, 0.65), dt);
    const accMul = 1 + 0.25 * dAcc.step(lerpRange(lat, -80, -230), dt);
    const prMul = 1 + 0.5 * dPr.step(lerpRange(b.pressure, 0.8, 1.0), dt);
    out[i] = taper * dirMul * accMul * prMul;
  }
  return out;
}

function circleCap(c: Vec, r: number, from: number, to: number, steps: number): Vec[] {
  const out: Vec[] = [];
  for (let i = 0; i <= steps; i++) {
    const a = from + ((to - from) * i) / steps;
    out.push([c[0] + r * Math.cos(a), c[1] + r * Math.sin(a)]);
  }
  return out;
}

/** Variable-width round-tip outline: left offsets, end cap, right offsets (reversed), start cap. Skips reversed offset points. */
export function roundOutline(pts: Vec[], radii: number[]): Vec[] {
  const n = pts.length;
  if (n === 1) return circleCap(pts[0]!, radii[0]!, 0, Math.PI * 2, 12).slice(0, -1);
  const left: Vec[] = [];
  const right: Vec[] = [];
  const tx = new Float64Array(n);
  const ty = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const a = pts[Math.max(0, i - 1)]!;
    const b = pts[Math.min(n - 1, i + 1)]!;
    let dx = b[0] - a[0];
    let dy = b[1] - a[1];
    const l = Math.hypot(dx, dy) || 1;
    tx[i] = dx / l;
    ty[i] = dy / l;
  }
  const push = (side: Vec[], p: Vec, ref: Vec, prevRef: Vec | undefined, prevSide: Vec | undefined) => {
    if (prevSide && prevRef) {
      // skip an offset point that moves against the centreline direction (inner side of a tight curve)
      const cx = ref[0] - prevRef[0];
      const cy = ref[1] - prevRef[1];
      const ox = p[0] - prevSide[0];
      const oy = p[1] - prevSide[1];
      if (cx * ox + cy * oy < 0) return false;
    }
    side.push(p);
    return true;
  };
  let lastRefL: Vec | undefined;
  let lastRefR: Vec | undefined;
  for (let i = 0; i < n; i++) {
    const p = pts[i]!;
    const r = radii[i]!;
    const nx = -ty[i]!;
    const ny = tx[i]!;
    const lp: Vec = [p[0] + nx * r, p[1] + ny * r];
    const rp: Vec = [p[0] - nx * r, p[1] - ny * r];
    if (push(left, lp, p, lastRefL, left[left.length - 1])) lastRefL = p;
    if (push(right, rp, p, lastRefR, right[right.length - 1])) lastRefR = p;
  }
  const a0 = Math.atan2(ty[n - 1]!, tx[n - 1]!);
  const endCap = circleCap(pts[n - 1]!, radii[n - 1]!, a0 + Math.PI / 2, a0 - Math.PI / 2, 8);
  const b0 = Math.atan2(ty[0]!, tx[0]!);
  const startCap = circleCap(pts[0]!, radii[0]!, b0 - Math.PI / 2, b0 - (3 * Math.PI) / 2, 8);
  return [...left, ...endCap, ...right.reverse(), ...startCap];
}

/** Union-of-hulls outline for a fixed-shape (chisel) tip: one convex hull of the tip at consecutive points per segment. */
export function sweepOutlines(pts: Vec[], tip: Vec[]): Vec[][] {
  const hull = (a: Vec[]): Vec[] => {
    const p = a.slice().sort((u, v) => u[0] - v[0] || u[1] - v[1]);
    const cross = (o: Vec, u: Vec, v: Vec) => (u[0] - o[0]) * (v[1] - o[1]) - (u[1] - o[1]) * (v[0] - o[0]);
    const lower: Vec[] = [];
    for (const q of p) {
      while (lower.length >= 2 && cross(lower[lower.length - 2]!, lower[lower.length - 1]!, q) <= 0) lower.pop();
      lower.push(q);
    }
    const upper: Vec[] = [];
    for (let i = p.length - 1; i >= 0; i--) {
      const q = p[i]!;
      while (upper.length >= 2 && cross(upper[upper.length - 2]!, upper[upper.length - 1]!, q) <= 0) upper.pop();
      upper.push(q);
    }
    lower.pop();
    upper.pop();
    return lower.concat(upper);
  };
  const place = (c: Vec): Vec[] => tip.map((t) => [c[0] + t[0], c[1] + t[1]] as Vec);
  const out: Vec[][] = [];
  if (pts.length === 1) return [hull(place(pts[0]!))];
  for (let i = 1; i < pts.length; i++) out.push(hull([...place(pts[i - 1]!), ...place(pts[i]!)]));
  return out;
}

export interface Tessellated {
  outlines: Vec[][];
  pointsModeled: number;
}

export function tessellateTs(s: Pick<Stroke, 'brush' | 'size' | 'points'>, opt: { unitCm?: number; accelSign?: number } = {}): Tessellated {
  const unitCm = opt.unitCm ?? 2.54 / 96;
  const m = modelInputs(s.points);
  if (m.length === 0) return { outlines: [], pointsModeled: 0 };
  // drop modeled points closer than 0.3 px to the previous one (keeps last), to bound outline size
  const keep: Modeled[] = [m[0]!];
  for (let i = 1; i < m.length; i++) {
    const k = keep[keep.length - 1]!;
    if (Math.hypot(m[i]!.x - k.x, m[i]!.y - k.y) >= 0.3 || i === m.length - 1) keep.push(m[i]!);
  }
  const pts: Vec[] = keep.map((p) => [p.x, p.y]);
  if (s.brush === 'highlighter') {
    // chisel tip: ellipse with semi-axes (0.25 * size / 2, size / 2) rotated 150 degrees
    const rot = (150 * Math.PI) / 180;
    const a = (0.25 * s.size) / 2;
    const b = s.size / 2;
    const tip: Vec[] = [];
    for (let i = 0; i < 20; i++) {
      const th = (i / 20) * Math.PI * 2;
      const ex = a * Math.cos(th);
      const ey = b * Math.sin(th);
      tip.push([ex * Math.cos(rot) - ey * Math.sin(rot), ex * Math.sin(rot) + ey * Math.cos(rot)]);
    }
    // thin the centreline to ~ a quarter of the tip width
    const thin: Vec[] = [pts[0]!];
    for (let i = 1; i < pts.length; i++) {
      const k = thin[thin.length - 1]!;
      if (Math.hypot(pts[i]![0] - k[0], pts[i]![1] - k[1]) >= a * 0.6 || i === pts.length - 1) thin.push(pts[i]!);
    }
    return { outlines: sweepOutlines(thin, tip), pointsModeled: m.length };
  }
  const mult = s.brush === 'pressure-pen' ? pressurePenMultipliers(keep, s.size, unitCm, opt.accelSign ?? 1) : keep.map(() => 1);
  const radii = mult.map((k) => (s.size * k) / 2);
  return { outlines: [roundOutline(pts, radii)], pointsModeled: m.length };
}
