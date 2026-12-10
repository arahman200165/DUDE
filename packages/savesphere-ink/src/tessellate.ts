/**
 * Stroke tessellation: the TypeScript port of the stock brushes (see `brushes.ts` for the ported behaviour).
 * A stroke's input points become outline polygons to fill with the nonzero rule. Pure and deterministic.
 */
import { HIGHLIGHTER_TIP, INPUT_MODEL, MIN_MODELED_SPACING, PRESSURE_PEN } from './brushes.js';
import { PORTABLE_UNIT_CM } from './constants.js';
import type { InkPoint, Stroke, Vec } from './types.js';

export interface Modeled {
  x: number;
  y: number;
  /** Milliseconds. */
  t: number;
  pressure: number;
}

export interface Tessellated {
  /** Closed polygons, filled with the nonzero rule. */
  outlines: Vec[][];
}

/** Sliding-window position and pressure average, after upsampling gaps longer than the model's period. */
export function modelInputs(pts: readonly InkPoint[]): Modeled[] {
  const n = pts.length;
  if (n === 0) return [];
  const raw: Modeled[] = [];
  for (let i = 0; i < n; i++) {
    const p = pts[i]!;
    if (i > 0) {
      const q = pts[i - 1]!;
      const gap = p.t - q.t;
      const k = Math.ceil(gap / INPUT_MODEL.upsampleMs);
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
    while (raw[lo]!.t < r.t - INPUT_MODEL.windowMs) {
      sx -= raw[lo]!.x;
      sy -= raw[lo]!.y;
      sp -= raw[lo]!.pressure;
      cnt--;
      lo++;
    }
    out.push({ x: sx / cnt, y: sy / cnt, t: r.t, pressure: sp / cnt });
  }
  // pin the ends to the real first and last position (the window average would otherwise shorten the stroke)
  out[0]!.x = raw[0]!.x;
  out[0]!.y = raw[0]!.y;
  const last = out[out.length - 1]!;
  last.x = raw[raw.length - 1]!.x;
  last.y = raw[raw.length - 1]!.y;
  return out;
}

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));
/** Position of `v` between `a` and `b` (either order), clamped to 0 to 1. */
const rangePos = (v: number, a: number, b: number): number => clamp01((v - a) / (b - a));

class Damper {
  private v: number | undefined;
  constructor(private readonly tau: number) {}
  step(x: number, dtSec: number): number {
    if (this.v === undefined) this.v = x;
    else this.v += (x - this.v) * (1 - Math.exp(-dtSec / this.tau));
    return this.v;
  }
}

/** Per-point diameter multiplier of the pressure pen. `accelSign` flips the lateral-acceleration convention (used to prove the oracle diff is sensitive). */
export function pressurePenMultipliers(m: readonly Modeled[], size: number, unitCm: number = PORTABLE_UNIT_CM, accelSign = 1): number[] {
  const n = m.length;
  const out = new Array<number>(n).fill(1);
  if (n < 2) return out;
  const dist = new Float64Array(n);
  for (let i = 1; i < n; i++) dist[i] = dist[i - 1]! + Math.hypot(m[i]!.x - m[i - 1]!.x, m[i]!.y - m[i - 1]!.y);
  const total = dist[n - 1]!;
  const P = PRESSURE_PEN;
  const dDir = new Damper(P.directionY.dampMs / 1000);
  const dAcc = new Damper(P.lateralAcceleration.dampMs / 1000);
  const dPr = new Damper(P.pressure.dampMs / 1000);
  let prevVx = 0;
  let prevVy = 0;
  let prevDirX = 0;
  let prevDirY = 0;
  for (let i = 0; i < n; i++) {
    const a = m[Math.max(0, i - 1)]!;
    const b = m[i]!;
    const dt = Math.max(1e-4, (b.t - a.t) / 1000);
    const vx = i > 0 ? (b.x - a.x) / dt : 0;
    const vy = i > 0 ? (b.y - a.y) / dt : 0;
    const speed = Math.hypot(vx, vy);
    let dirX = prevDirX;
    let dirY = prevDirY;
    if (speed > 1e-6) {
      dirX = vx / speed;
      dirY = vy / speed;
    }
    // lateral acceleration in cm/s^2: the part of dv/dt perpendicular to the direction of travel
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
    const taper = 1 - P.taper.gain * (1 - rangePos(remaining, P.taper.remainingBrushSizes[0], P.taper.remainingBrushSizes[1]));
    const dirMul = 1 + P.directionY.gain * dDir.step(rangePos(dirY, P.directionY.range[0], P.directionY.range[1]), dt);
    const accMul = 1 + P.lateralAcceleration.gain * dAcc.step(rangePos(lat, P.lateralAcceleration.range[0], P.lateralAcceleration.range[1]), dt);
    const prMul = 1 + P.pressure.gain * dPr.step(rangePos(b.pressure, P.pressure.range[0], P.pressure.range[1]), dt);
    out[i] = taper * dirMul * accMul * prMul;
  }
  return out;
}

function circleArc(c: Vec, r: number, from: number, to: number, steps: number): Vec[] {
  const out: Vec[] = [];
  for (let i = 0; i <= steps; i++) {
    const a = from + ((to - from) * i) / steps;
    out.push([c[0] + r * Math.cos(a), c[1] + r * Math.sin(a)]);
  }
  return out;
}

/** Variable-width round-tip outline: left offsets, end cap, right offsets reversed, start cap. Offset points that move against the centreline are skipped. */
export function roundOutline(pts: readonly Vec[], radii: readonly number[]): Vec[] {
  const n = pts.length;
  if (n === 1) return circleArc(pts[0]!, radii[0]!, 0, Math.PI * 2, 12).slice(0, -1);
  const left: Vec[] = [];
  const right: Vec[] = [];
  const tx = new Float64Array(n);
  const ty = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const a = pts[Math.max(0, i - 1)]!;
    const b = pts[Math.min(n - 1, i + 1)]!;
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const l = Math.hypot(dx, dy) || 1;
    tx[i] = dx / l;
    ty[i] = dy / l;
  }
  const push = (side: Vec[], p: Vec, ref: Vec, prevRef: Vec | undefined, prevSide: Vec | undefined): boolean => {
    if (prevSide && prevRef) {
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
    if (push(left, [p[0] + nx * r, p[1] + ny * r], p, lastRefL, left[left.length - 1])) lastRefL = p;
    if (push(right, [p[0] - nx * r, p[1] - ny * r], p, lastRefR, right[right.length - 1])) lastRefR = p;
  }
  const a0 = Math.atan2(ty[n - 1]!, tx[n - 1]!);
  const endCap = circleArc(pts[n - 1]!, radii[n - 1]!, a0 + Math.PI / 2, a0 - Math.PI / 2, 8);
  const b0 = Math.atan2(ty[0]!, tx[0]!);
  const startCap = circleArc(pts[0]!, radii[0]!, b0 - Math.PI / 2, b0 - (3 * Math.PI) / 2, 8);
  return [...left, ...endCap, ...right.reverse(), ...startCap];
}

function convexHull(a: readonly Vec[]): Vec[] {
  const p = a.slice().sort((u, v) => u[0] - v[0] || u[1] - v[1]);
  const cross = (o: Vec, u: Vec, v: Vec): number => (u[0] - o[0]) * (v[1] - o[1]) - (u[1] - o[1]) * (v[0] - o[0]);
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
}

/** Union-of-hulls outline for a fixed-shape tip: one convex hull of the tip at two consecutive points per segment. */
export function sweepOutlines(pts: readonly Vec[], tip: readonly Vec[]): Vec[][] {
  const place = (c: Vec): Vec[] => tip.map((t) => [c[0] + t[0], c[1] + t[1]] as Vec);
  if (pts.length === 1) return [convexHull(place(pts[0]!))];
  const out: Vec[][] = [];
  for (let i = 1; i < pts.length; i++) out.push(convexHull([...place(pts[i - 1]!), ...place(pts[i]!)]));
  return out;
}

function chiselTip(size: number): { tip: Vec[]; halfWidth: number } {
  const rot = (HIGHLIGHTER_TIP.rotationDeg * Math.PI) / 180;
  const a = (HIGHLIGHTER_TIP.widthScale * size) / 2;
  const b = size / 2;
  const tip: Vec[] = [];
  for (let i = 0; i < HIGHLIGHTER_TIP.segments; i++) {
    const th = (i / HIGHLIGHTER_TIP.segments) * Math.PI * 2;
    const ex = a * Math.cos(th);
    const ey = b * Math.sin(th);
    tip.push([ex * Math.cos(rot) - ey * Math.sin(rot), ex * Math.sin(rot) + ey * Math.cos(rot)]);
  }
  return { tip, halfWidth: a };
}

export interface TessellateOptions {
  unitCm?: number;
  accelSign?: number;
}

export function tessellateStroke(s: Pick<Stroke, 'brush' | 'size' | 'points'>, opt: TessellateOptions = {}): Tessellated {
  const m = modelInputs(s.points);
  if (m.length === 0) return { outlines: [] };
  const keep: Modeled[] = [m[0]!];
  for (let i = 1; i < m.length; i++) {
    const k = keep[keep.length - 1]!;
    if (Math.hypot(m[i]!.x - k.x, m[i]!.y - k.y) >= MIN_MODELED_SPACING || i === m.length - 1) keep.push(m[i]!);
  }
  const pts: Vec[] = keep.map((p) => [p.x, p.y]);
  if (s.brush === 'highlighter') {
    const { tip, halfWidth } = chiselTip(s.size);
    // thin the centreline to about a quarter of the tip width
    const thin: Vec[] = [pts[0]!];
    for (let i = 1; i < pts.length; i++) {
      const k = thin[thin.length - 1]!;
      if (Math.hypot(pts[i]![0] - k[0], pts[i]![1] - k[1]) >= halfWidth * 0.6 || i === pts.length - 1) thin.push(pts[i]!);
    }
    return { outlines: sweepOutlines(thin, tip) };
  }
  const mult = s.brush === 'pressure-pen' ? pressurePenMultipliers(keep, s.size, opt.unitCm ?? PORTABLE_UNIT_CM, opt.accelSign ?? 1) : keep.map(() => 1);
  return { outlines: [roundOutline(pts, mult.map((k) => (s.size * k) / 2))] };
}
