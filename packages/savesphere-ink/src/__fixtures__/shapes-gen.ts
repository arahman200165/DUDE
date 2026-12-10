/** Hand-drawn shape generator for the shapes fixture (ground truth labels) and the freehand distractors. */
import { Rng, smoothNoise } from './rng.js';
import { simulateStroke, type Vec, type WriterStyle } from './pen-sim.js';
import type { InkPoint } from '../types.js';

export type ShapeLabel = 'line' | 'rectangle' | 'ellipse' | 'triangle' | 'arrow' | 'freehand';

const rot = (p: Vec, c: Vec, a: number): Vec => {
  const dx = p[0] - c[0];
  const dy = p[1] - c[1];
  return [c[0] + dx * Math.cos(a) - dy * Math.sin(a), c[1] + dx * Math.sin(a) + dy * Math.cos(a)];
};

/** Insert rounded-corner points: replace each interior vertex with two points at distance r along the adjacent edges. */
function roundCorners(poly: Vec[], r: number, closed: boolean): Vec[] {
  const out: Vec[] = [];
  const n = poly.length;
  const start = closed ? 0 : 1;
  const end = closed ? n : n - 1;
  if (!closed) out.push(poly[0]!);
  for (let i = start; i < end; i++) {
    const p = poly[(i + n) % n]!;
    const a = poly[(i - 1 + n) % n]!;
    const b = poly[(i + 1) % n]!;
    const la = Math.hypot(a[0] - p[0], a[1] - p[1]);
    const lb = Math.hypot(b[0] - p[0], b[1] - p[1]);
    const ra = Math.min(r, la * 0.3);
    const rb = Math.min(r, lb * 0.3);
    out.push([p[0] + ((a[0] - p[0]) / la) * ra, p[1] + ((a[1] - p[1]) / la) * ra]);
    out.push(p);
    out.push([p[0] + ((b[0] - p[0]) / lb) * rb, p[1] + ((b[1] - p[1]) / lb) * rb]);
  }
  if (!closed) out.push(poly[n - 1]!);
  return out;
}

/** Walk a closed polygon starting at vertex 0, returning the path plus an overshoot/gap of `closeFrac` of the perimeter. */
function closePath(poly: Vec[], closeFrac: number): Vec[] {
  const pts = [...poly, poly[0]!];
  let per = 0;
  for (let i = 1; i < pts.length; i++) per += Math.hypot(pts[i]![0] - pts[i - 1]![0], pts[i]![1] - pts[i - 1]![1]);
  const extra = closeFrac * per;
  if (extra > 0) {
    // overshoot past the start along the first edge
    let rem = extra;
    let i = 1;
    const out = [...pts];
    while (rem > 0 && i < pts.length) {
      const a = pts[i - 1]!;
      const b = pts[i]!;
      const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (l >= rem) {
        out.push([a[0] + ((b[0] - a[0]) / l) * rem, a[1] + ((b[1] - a[1]) / l) * rem]);
        rem = 0;
      } else {
        out.push(b);
        rem -= l;
        i++;
      }
    }
    return out;
  }
  // gap: stop short of the start
  let rem = -extra;
  const out = [...pts];
  while (rem > 0 && out.length > 2) {
    const a = out[out.length - 2]!;
    const b = out[out.length - 1]!;
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (l > rem) {
      out[out.length - 1] = [b[0] + ((a[0] - b[0]) / l) * rem, b[1] + ((a[1] - b[1]) / l) * rem];
      rem = 0;
    } else {
      out.pop();
      rem -= l;
    }
  }
  return out;
}

export interface GeneratedShape {
  label: ShapeLabel;
  /** Fine label of freehand distractors. */
  kind: string;
  points: InkPoint[];
}

export function genShape(label: ShapeLabel, cx: number, cy: number, maxSize: number, style: WriterStyle, rng: Rng): GeneratedShape {
  const c: Vec = [cx, cy];
  const angle = rng.next() < 0.6 ? rng.range(-0.12, 0.12) + (rng.next() < 0.5 ? 0 : Math.PI / 2) : rng.range(0, Math.PI);
  let ctrl: Vec[] = [];
  let smooth = false;
  let kind: string = label;
  const half = maxSize / 2;
  const sp = rng.range(0.8, 1.2);
  switch (label) {
    case 'line': {
      const len = rng.range(0.5, 1) * maxSize * 0.95;
      const a = rng.range(0, Math.PI * 2);
      const bow = rng.range(-0.025, 0.025) * len;
      const p0: Vec = [cx - (Math.cos(a) * len) / 2, cy - (Math.sin(a) * len) / 2];
      const p1: Vec = [cx + (Math.cos(a) * len) / 2, cy + (Math.sin(a) * len) / 2];
      const mid: Vec = [cx - Math.sin(a) * bow, cy + Math.cos(a) * bow];
      ctrl = [p0, mid, p1];
      smooth = true;
      break;
    }
    case 'rectangle': {
      const w = rng.range(0.45, 1) * maxSize;
      const h = rng.range(0.35, 0.9) * maxSize * 0.8;
      const tilt = rng.next() < 0.7 ? rng.range(-0.07, 0.07) : rng.range(-0.5, 0.5);
      let poly: Vec[] = [[cx - w / 2, cy - h / 2], [cx + w / 2, cy - h / 2], [cx + w / 2, cy + h / 2], [cx - w / 2, cy + h / 2]];
      poly = poly.map((p) => rot(p, c, tilt + (rng.next() < 0.1 ? 0 : 0)));
      // slightly non-orthogonal drawing: perturb vertices
      poly = poly.map((p) => [p[0] + rng.gauss() * maxSize * 0.012, p[1] + rng.gauss() * maxSize * 0.012] as Vec);
      const s = rng.int(0, 3);
      poly = [...poly.slice(s), ...poly.slice(0, s)];
      if (rng.next() < 0.5) poly.reverse();
      ctrl = roundCorners(poly, rng.range(2, 8), true);
      ctrl = closePath(ctrl, rng.range(-0.05, 0.06));
      smooth = true;
      break;
    }
    case 'ellipse': {
      const a = rng.range(0.4, 1) * half;
      const b = (rng.next() < 0.25 ? 1 : rng.range(0.4, 1)) * a * (rng.next() < 0.5 ? 1 : 0.7);
      const tilt = angle;
      const N = 64;
      const wob = smoothNoise(rng, N + 8, 12);
      const dir = rng.next() < 0.5 ? 1 : -1;
      const a0 = rng.range(0, Math.PI * 2);
      const sweep = Math.PI * 2 * (1 + rng.range(-0.04, 0.08));
      for (let i = 0; i <= N; i++) {
        const th = a0 + (dir * sweep * i) / N;
        const k = 1 + 0.015 * wob[i]!;
        ctrl.push(rot([cx + a * k * Math.cos(th), cy + b * k * Math.sin(th)], c, tilt));
      }
      smooth = true;
      break;
    }
    case 'triangle': {
      let poly: Vec[] = [];
      for (let tries = 0; tries < 50; tries++) {
        const r = half * rng.range(0.55, 1);
        const base = rng.range(0, Math.PI * 2);
        const ang = [base, base + rng.range(1.7, 2.6), base + rng.range(3.7, 4.6)];
        poly = ang.map((t) => [cx + r * Math.cos(t), cy + r * Math.sin(t)] as Vec);
        // min interior angle > 25 degrees
        const a = poly;
        const angles = [0, 1, 2].map((i) => {
          const p = a[i]!;
          const q = a[(i + 1) % 3]!;
          const s = a[(i + 2) % 3]!;
          const v1: Vec = [q[0] - p[0], q[1] - p[1]];
          const v2: Vec = [s[0] - p[0], s[1] - p[1]];
          return Math.acos((v1[0] * v2[0] + v1[1] * v2[1]) / (Math.hypot(...v1) * Math.hypot(...v2)));
        });
        if (Math.min(...angles) > 0.45) break;
      }
      poly = poly.map((p) => [p[0] + rng.gauss() * maxSize * 0.01, p[1] + rng.gauss() * maxSize * 0.01] as Vec);
      ctrl = roundCorners(poly, rng.range(2, 7), true);
      ctrl = closePath(ctrl, rng.range(-0.05, 0.06));
      smooth = true;
      break;
    }
    case 'arrow': {
      const len = rng.range(0.6, 1) * maxSize;
      const a = rng.range(0, Math.PI * 2);
      const p0: Vec = [cx - (Math.cos(a) * len) / 2, cy - (Math.sin(a) * len) / 2];
      const p1: Vec = [cx + (Math.cos(a) * len) / 2, cy + (Math.sin(a) * len) / 2];
      const hl = Math.max(16, len * rng.range(0.16, 0.26));
      const ha = rng.range(0.4, 0.62);
      const w1: Vec = [p1[0] - hl * Math.cos(a - ha), p1[1] - hl * Math.sin(a - ha)];
      const w2: Vec = [p1[0] - hl * Math.cos(a + ha), p1[1] - hl * Math.sin(a + ha)];
      const jit = (p: Vec): Vec => [p[0] + rng.gauss() * 1.2, p[1] + rng.gauss() * 1.2];
      const poly = [p0, p1, jit(w1), jit(p1), jit(w2)];
      ctrl = roundCorners(poly, 2.5, false);
      smooth = true;
      break;
    }
    case 'freehand': {
      const kinds = ['sine', 'spiral', 'scribble', 'pentagon', 'hexagon', 'arc', 'zigzag', 'star'];
      kind = rng.pick(kinds);
      if (kind === 'sine') {
        const len = maxSize * 0.95;
        const cyc = rng.range(1.5, 3);
        const amp = len * rng.range(0.08, 0.18);
        for (let i = 0; i <= 48; i++) ctrl.push([cx - len / 2 + (len * i) / 48, cy + amp * Math.sin((i / 48) * cyc * Math.PI * 2)]);
        smooth = true;
      } else if (kind === 'spiral') {
        const turns = rng.range(1.8, 3);
        for (let i = 0; i <= 80; i++) {
          const f = i / 80;
          ctrl.push([cx + half * 0.9 * f * Math.cos(f * turns * Math.PI * 2), cy + half * 0.9 * f * Math.sin(f * turns * Math.PI * 2)]);
        }
        smooth = true;
      } else if (kind === 'scribble') {
        const nx = smoothNoise(rng, 60, 6);
        const ny = smoothNoise(rng, 60, 6);
        for (let i = 0; i < 60; i++) ctrl.push([cx + nx[i]! * half * 0.45, cy + ny[i]! * half * 0.45]);
        smooth = true;
      } else if (kind === 'pentagon' || kind === 'hexagon') {
        const n = kind === 'pentagon' ? 5 : 6;
        const r = half * rng.range(0.6, 1);
        const b0 = rng.range(0, Math.PI * 2);
        let poly: Vec[] = [];
        for (let i = 0; i < n; i++) poly.push([cx + r * Math.cos(b0 + (i * Math.PI * 2) / n), cy + r * Math.sin(b0 + (i * Math.PI * 2) / n)]);
        poly = poly.map((p) => [p[0] + rng.gauss() * 1.2, p[1] + rng.gauss() * 1.2] as Vec);
        ctrl = closePath(roundCorners(poly, rng.range(2, 5), true), rng.range(-0.03, 0.05));
        smooth = true;
      } else if (kind === 'arc') {
        const r = half * rng.range(0.5, 1);
        const a0 = rng.range(0, Math.PI * 2);
        const sw = rng.range(1.6, 4.0);
        for (let i = 0; i <= 40; i++) ctrl.push([cx + r * Math.cos(a0 + (sw * i) / 40), cy + r * Math.sin(a0 + (sw * i) / 40)]);
        smooth = true;
      } else if (kind === 'zigzag') {
        const n = rng.int(4, 6);
        const len = maxSize * 0.9;
        const poly: Vec[] = [];
        for (let i = 0; i < n; i++) poly.push([cx - len / 2 + (len * i) / (n - 1), cy + (i % 2 ? 1 : -1) * len * rng.range(0.12, 0.2)]);
        ctrl = roundCorners(poly, 3, false);
        smooth = true;
      } else {
        // 5-point star in one stroke
        const r = half * rng.range(0.7, 1);
        const b0 = -Math.PI / 2 + rng.range(-0.3, 0.3);
        const pts: Vec[] = [];
        for (let i = 0; i <= 5; i++) pts.push([cx + r * Math.cos(b0 + (i * 4 * Math.PI) / 5), cy + r * Math.sin(b0 + (i * 4 * Math.PI) / 5)]);
        ctrl = roundCorners(pts, 2.5, false);
        smooth = true;
      }
      break;
    }
  }
  const points = simulateStroke(ctrl, style, rng, { smooth, speed: style.speed * sp * 0.8, pressureScale: rng.range(0.85, 1.15) });
  return { label, kind, points };
}
