/**
 * The two coordinate systems an annotation tool works in, and the maps between them and the screen (32-SS4, Milestone 978, PD-219, PD-226). Pure math, no DOM.
 *
 * - **User space** (quads, comment points, text boxes): the page's own PDF coordinate system before `/Rotate` and scale, y up, 1 unit = 1/72 inch times `/UserUnit`.
 * - **Ink space** (annotation ink): the un-rotated crop box at 100 % zoom, origin at its top-left corner, y down, 1 unit = one CSS pixel at 96 dpi (`PORTABLE_UNIT_CM`, PD-219).
 * - **Viewport space**: CSS pixels from the top-left corner of the rendered page element (what `PageTransform` maps user space to).
 *
 * The ink container of a page is laid out at its ink-space size and given a CSS `matrix()` to the viewport, so the ink controller (which maps pointer positions through a frame) draws and
 * stores in ink space at every zoom and every rotation.
 */
import type { Matrix, PageGeometry, PageTransform, Point } from '../coordinates.js';

/** Ink units per user-space unit: a user unit is `userUnit / 72` inch and an ink unit 1/96 inch. */
export const inkUnitsPerUserUnit = (geometry: Pick<PageGeometry, 'userUnit'>): number => (96 / 72) * (geometry.userUnit ?? 1);

/** The un-rotated page's size in ink units (the size of the page's ink container). */
export function inkPageSize(geometry: PageGeometry): { width: number; height: number } {
  const k = inkUnitsPerUserUnit(geometry);
  return { width: (geometry.view[2] - geometry.view[0]) * k, height: (geometry.view[3] - geometry.view[1]) * k };
}

export function inkToUser(geometry: PageGeometry, point: Point): [number, number] {
  const k = inkUnitsPerUserUnit(geometry);
  return [geometry.view[0] + point[0] / k, geometry.view[3] - point[1] / k];
}

export function userToInk(geometry: PageGeometry, point: Point): [number, number] {
  const k = inkUnitsPerUserUnit(geometry);
  return [(point[0] - geometry.view[0]) * k, (geometry.view[3] - point[1]) * k];
}

/** The matrix from ink space to viewport pixels: the CSS `transform: matrix(...)` of the ink container (transform origin top-left). */
export function inkToViewportMatrix(geometry: PageGeometry, transform: PageTransform): Matrix {
  const k = inkUnitsPerUserUnit(geometry);
  const [a, b, c, d, e, f] = transform.matrix;
  const [x0, , , y1] = geometry.view;
  return [a / k, b / k, -c / k, -d / k, a * x0 + c * y1 + e, b * x0 + d * y1 + f];
}

export function applyMatrix(m: Matrix, point: Point): [number, number] {
  return [m[0] * point[0] + m[2] * point[1] + m[4], m[1] * point[0] + m[3] * point[1] + m[5]];
}

export function invertMatrix(m: Matrix): Matrix | null {
  const det = m[0] * m[3] - m[1] * m[2];
  if (!Number.isFinite(det) || det === 0) return null;
  const a = m[3] / det;
  const b = -m[1] / det;
  const c = -m[2] / det;
  const d = m[0] / det;
  return [a, b, c, d, -(a * m[4] + c * m[5]), -(b * m[4] + d * m[5])];
}

/** `matrix(...)` as a CSS transform string. */
export const cssMatrix = (m: Matrix): string => `matrix(${m.map((v) => Math.round(v * 1e6) / 1e6).join(',')})`;

/** A client point (pointer event) to ink space, given the page element's client origin. Null for a degenerate matrix. */
export function clientToInk(matrix: Matrix, origin: { left: number; top: number }, clientX: number, clientY: number): [number, number] | null {
  const inverse = invertMatrix(matrix);
  return inverse === null ? null : applyMatrix(inverse, [clientX - origin.left, clientY - origin.top]);
}

/** A screen-space (viewport pixel) vector as a user-space vector (the linear part of the transform only: no translation). */
export function viewportDeltaToUser(transform: PageTransform, delta: Point): [number, number] {
  const [a, b, c, d] = transform.matrix;
  const det = a * d - b * c;
  if (det === 0) return [0, 0];
  return [(d * delta[0] - c * delta[1]) / det, (-b * delta[0] + a * delta[1]) / det];
}

/** A user-space point to ink space through the viewport: kept for specs that compare the two routes. */
export const userToViewportViaInk = (geometry: PageGeometry, transform: PageTransform, userPoint: Point): [number, number] =>
  applyMatrix(inkToViewportMatrix(geometry, transform), userToInk(geometry, userPoint));

