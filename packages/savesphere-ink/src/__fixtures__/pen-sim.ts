/**
 * Pen-input simulator: turns an ideal path (polyline) into S Pen-like samples at ~240 Hz with a velocity profile,
 * pressure curve, tilt/orientation drift, tremor and digitizer jitter. Deterministic for a given Rng.
 */
import { Rng, smoothNoise } from './rng.js';
import type { InkPoint } from '../types.js';

export type Vec = [number, number];

export interface WriterStyle {
  /** Mean writing speed, px/s (handwriting is roughly 250-450 px/s at 96 dpi). */
  speed: number;
  /** Mean pressure plateau 0..1. */
  pressure: number;
  /** Mean tilt (rad). */
  tilt: number;
  /** Mean orientation (rad). */
  orientation: number;
  /** Sample period in ms (4.1667 = 240 Hz). */
  periodMs: number;
  /** Tremor amplitude, px. */
  tremor: number;
  /** Digitizer jitter sigma, px. */
  jitter: number;
}

export const DEFAULT_STYLE: WriterStyle = {
  speed: 340,
  pressure: 0.5,
  tilt: 0.7,
  orientation: 3.9,
  periodMs: 1000 / 240,
  tremor: 0.3,
  jitter: 0.07,
};

/** Centripetal-ish Catmull-Rom subdivision of a control polyline into ~`step` px segments. */
export function densify(ctrl: Vec[], step: number, smooth: boolean): Vec[] {
  if (ctrl.length < 2) return ctrl.slice();
  const out: Vec[] = [];
  const n = ctrl.length;
  for (let i = 0; i < n - 1; i++) {
    const p0 = ctrl[Math.max(0, i - 1)]!;
    const p1 = ctrl[i]!;
    const p2 = ctrl[i + 1]!;
    const p3 = ctrl[Math.min(n - 1, i + 2)]!;
    const len = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
    const k = Math.max(1, Math.round(len / step));
    for (let j = 0; j < k; j++) {
      const u = j / k;
      if (smooth) {
        const u2 = u * u;
        const u3 = u2 * u;
        out.push([
          0.5 * (2 * p1[0] + (-p0[0] + p2[0]) * u + (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * u2 + (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * u3),
          0.5 * (2 * p1[1] + (-p0[1] + p2[1]) * u + (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * u2 + (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * u3),
        ]);
      } else {
        out.push([p1[0] + (p2[0] - p1[0]) * u, p1[1] + (p2[1] - p1[1]) * u]);
      }
    }
  }
  out.push(ctrl[n - 1]!);
  return out;
}

const smoothstep = (a: number) => (a <= 0 ? 0 : a >= 1 ? 1 : a * a * (3 - 2 * a));

export interface SimOptions {
  smooth: boolean;
  /** Pressure scale for this stroke (writer-level plus per-stroke variation applied by caller). */
  pressureScale?: number;
  /** Constant pressure (highlighter: little variation). */
  flatPressure?: boolean;
  /** Overrides the writer speed. */
  speed?: number;
}

/** Simulate one pen-down stroke along `ctrl`. Returns points with t in integer ms from the first sample. */
export function simulateStroke(ctrl: Vec[], style: WriterStyle, rng: Rng, opt: SimOptions): InkPoint[] {
  const dense = densify(ctrl, 0.5, opt.smooth);
  const n = dense.length;
  // arc length and curvature
  const s = new Float64Array(n);
  for (let i = 1; i < n; i++) s[i] = s[i - 1]! + Math.hypot(dense[i]![0] - dense[i - 1]![0], dense[i]![1] - dense[i - 1]![1]);
  const L = s[n - 1]!;
  const kappa = new Float64Array(n);
  const w = 6;
  for (let i = 0; i < n; i++) {
    const a = dense[Math.max(0, i - w)]!;
    const b = dense[i]!;
    const c = dense[Math.min(n - 1, i + w)]!;
    const a1 = Math.atan2(b[1] - a[1], b[0] - a[0]);
    const a2 = Math.atan2(c[1] - b[1], c[0] - b[0]);
    let da = a2 - a1;
    while (da > Math.PI) da -= 2 * Math.PI;
    while (da < -Math.PI) da += 2 * Math.PI;
    const ds = Math.max(1e-3, s[Math.min(n - 1, i + w)]! - s[Math.max(0, i - w)]!);
    kappa[i] = Math.abs(da) / ds;
  }
  const v0 = (opt.speed ?? style.speed) * rng.range(0.85, 1.15);
  const accelDist = Math.min(L * 0.3, 10);
  // time as a function of arc length
  const T = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    const sm = (s[i]! + s[i - 1]!) / 2;
    const ramp = 0.25 + 0.75 * Math.min(smoothstep(sm / Math.max(accelDist, 1e-6)), smoothstep((L - sm) / Math.max(accelDist, 1e-6)) * 0.9 + 0.1);
    const curv = Math.pow(1 / (1 + 8 * kappa[i]!), 1 / 3);
    const v = Math.max(15, v0 * ramp * curv);
    T[i] = T[i - 1]! + ((s[i]! - s[i - 1]!) / v) * 1000;
  }
  const D = T[n - 1]!;
  // sample times
  const times: number[] = [];
  let t = 0;
  let acc = 0;
  while (t < D) {
    times.push(Math.round(acc));
    t += style.periodMs * rng.range(0.985, 1.015);
    acc = t;
  }
  const lastT = Math.max(Math.round(D), (times[times.length - 1] ?? 0) + 1);
  if (times.length < 2 || times[times.length - 1]! < lastT) times.push(lastT);
  // dedupe non-increasing integer times
  for (let i = 1; i < times.length; i++) if (times[i]! <= times[i - 1]!) times[i] = times[i - 1]! + 1;
  const m = times.length;

  const tremorN = smoothNoise(rng, m, 14);
  const tremorT = smoothNoise(rng, m, 17);
  const pNoise = smoothNoise(rng, m, 9);
  const tiltN = smoothNoise(rng, m, 40);
  const oriN = smoothNoise(rng, m, 50);
  const pBase = (opt.pressureScale ?? 1) * style.pressure;
  const out: InkPoint[] = [];
  let idx = 0;
  for (let k = 0; k < m; k++) {
    const tk = times[k]!;
    while (idx < n - 2 && T[idx + 1]! < tk) idx++;
    const span = Math.max(1e-6, T[idx + 1]! - T[idx]!);
    const u = Math.min(1, Math.max(0, (tk - T[idx]!) / span));
    const p = dense[idx]!;
    const q = dense[Math.min(n - 1, idx + 1)]!;
    let x = p[0] + (q[0] - p[0]) * u;
    let y = p[1] + (q[1] - p[1]) * u;
    // normal for tremor
    const dx = q[0] - p[0];
    const dy = q[1] - p[1];
    const dl = Math.hypot(dx, dy) || 1;
    const nx = -dy / dl;
    const ny = dx / dl;
    const tr = tremorN[k]! * style.tremor;
    const tt = tremorT[k]! * style.tremor * 0.7;
    x += nx * tr + (dx / dl) * tt + rng.gauss() * style.jitter;
    y += ny * tr + (dy / dl) * tt + rng.gauss() * style.jitter;
    // pressure
    const ft = D > 0 ? tk / D : 0;
    const inMs = Math.min(40, D * 0.3);
    const rampIn = smoothstep(tk / Math.max(inMs, 1));
    const rampOut = smoothstep((D - tk) / Math.max(inMs * 0.8, 1));
    let pr = opt.flatPressure ? pBase * (1 + 0.03 * pNoise[k]!) : pBase * (0.12 + 0.88 * Math.min(rampIn, rampOut)) * (1 + 0.14 * pNoise[k]!) * (1 - 0.1 * (ft - 0.5));
    pr = Math.min(1, Math.max(0.01, pr));
    pr = Math.round(pr * 4095) / 4095; // S Pen: 4096 levels
    const tilt = Math.min(1.45, Math.max(0.1, style.tilt + 0.06 * tiltN[k]! + 0.04 * Math.sin(ft * 3)));
    let ori = style.orientation + 0.1 * oriN[k]! + rng.gauss() * 0.004;
    ori = ((ori % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
    out.push({
      x: Math.round(x * 1000) / 1000,
      y: Math.round(y * 1000) / 1000,
      t: tk,
      pressure: Math.round(pr * 10000) / 10000,
      tilt: Math.round(tilt * 1000) / 1000,
      orientation: Math.round(ori * 1000) / 1000,
    });
  }
  return out;
}

/** A pen-dot (i dot, full stop): a short hold with a small drift. */
export function simulateDot(at: Vec, style: WriterStyle, rng: Rng): InkPoint[] {
  const ctrl: Vec[] = [at, [at[0] + rng.range(-0.8, 0.8), at[1] + rng.range(-0.8, 0.8)]];
  return simulateStroke(ctrl, { ...style, tremor: 0.1 }, rng, { smooth: false, speed: 60 });
}
