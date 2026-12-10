import type { Matrix, Vec } from './types.js';

export const IDENTITY: Readonly<Matrix> = Object.freeze([1, 0, 0, 1, 0, 0]) as unknown as Readonly<Matrix>;

export const translation = (dx: number, dy: number): Matrix => [1, 0, 0, 1, dx, dy];
export const scaling = (sx: number, sy: number = sx, cx = 0, cy = 0): Matrix => [sx, 0, 0, sy, cx - sx * cx, cy - sy * cy];
export function rotation(angle: number, cx = 0, cy = 0): Matrix {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return [c, s, -s, c, cx - c * cx + s * cy, cy - s * cx - c * cy];
}

/** The transform that applies `m` first and then `n`. */
export function multiply(m: Readonly<Matrix>, n: Readonly<Matrix>): Matrix {
  return [
    n[0] * m[0] + n[2] * m[1],
    n[1] * m[0] + n[3] * m[1],
    n[0] * m[2] + n[2] * m[3],
    n[1] * m[2] + n[3] * m[3],
    n[0] * m[4] + n[2] * m[5] + n[4],
    n[1] * m[4] + n[3] * m[5] + n[5],
  ];
}

export function applyToPoint(m: Readonly<Matrix>, x: number, y: number): Vec {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

export const isIdentity = (m: Readonly<Matrix>): boolean => m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1 && m[4] === 0 && m[5] === 0;
export const isTranslation = (m: Readonly<Matrix>): boolean => m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1;

/** The inverse transform, or undefined for a singular matrix. */
export function invert(m: Readonly<Matrix>): Matrix | undefined {
  const det = m[0] * m[3] - m[1] * m[2];
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return undefined;
  const a = m[3] / det;
  const b = -m[1] / det;
  const c = -m[2] / det;
  const d = m[0] / det;
  return [a, b, c, d, -(a * m[4] + c * m[5]), -(b * m[4] + d * m[5])];
}

/** The mean linear scale of a transform, sqrt(|det|). */
export const meanScale = (m: Readonly<Matrix>): number => Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));

/** Decode the stored `x` field: absent is identity, two numbers a translation, six numbers a full matrix. */
export function matrixFromField(x: readonly number[] | undefined): Matrix | undefined {
  if (!x) return undefined;
  if (x.length === 2) return [1, 0, 0, 1, x[0]!, x[1]!];
  if (x.length === 6) return [x[0]!, x[1]!, x[2]!, x[3]!, x[4]!, x[5]!];
  return undefined;
}

/** Encode a transform for storage: a pure translation is two numbers (smaller updates), anything else six. */
export function matrixToField(m: Readonly<Matrix>): number[] {
  return isTranslation(m) ? [m[4], m[5]] : [m[0], m[1], m[2], m[3], m[4], m[5]];
}
