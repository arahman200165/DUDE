/**
 * Page geometry for the PDF viewer (32-SS4, Milestone 977, PD-225, PD-226). Pure math, no pdf.js and no DOM: the same transform `PageViewport` of pdf.js builds, so a quad stored in PDF user
 * space (before the page's own `/Rotate` and before any scale, see `../types.ts`) maps to viewport pixels and back at any zoom and any viewer rotation. A spec compares it against the real
 * `PageViewport` for every rotation and `/Rotate`.
 *
 * Terms: a **viewport point** is in CSS pixels from the top-left corner of the rendered page element (the rotated page as the reader sees it); a **page point** is in PDF user space of the page's
 * own coordinate system (origin where the page puts it, y up). The **total rotation** of a rendering is the page's own `/Rotate` plus the viewer's rotation; the viewer never changes the PDF.
 */

export type Point = readonly [number, number];
export type Matrix = readonly [number, number, number, number, number, number];

/** What the viewer needs of a page: the visible box in user space (`PDFPageProxy.view`), the page's own `/Rotate` and its `/UserUnit`. */
export interface PageGeometry {
  /** `[x0, y0, x1, y1]` in user space, `x0 < x1` and `y0 < y1`. */
  readonly view: readonly [number, number, number, number];
  /** The page's own `/Rotate`: 0, 90, 180 or 270. */
  readonly rotate: number;
  /** `/UserUnit`, default 1. */
  readonly userUnit?: number;
}

/** CSS pixels per PDF unit at 100 % zoom: a PDF unit is 1/72 inch and a CSS pixel 1/96 inch. */
export const CSS_UNITS = 96 / 72;

/** A rotation as 0, 90, 180 or 270 (a multiple of 90 is rounded to the nearest, anything else is treated as 0). */
export function normalizeRotation(degrees: number): 0 | 90 | 180 | 270 {
  if (!Number.isFinite(degrees)) return 0;
  const snapped = Math.round(degrees / 90) * 90;
  const mod = ((snapped % 360) + 360) % 360;
  return mod as 0 | 90 | 180 | 270;
}

export interface PageTransform {
  /** Pixels per user-space unit: the zoom factor times `CSS_UNITS` times the page's `userUnit`. */
  readonly scale: number;
  /** The rotation applied in total (page `/Rotate` plus the viewer's), 0, 90, 180 or 270. */
  readonly rotation: 0 | 90 | 180 | 270;
  /** The affine matrix from user space to viewport pixels (the same six numbers as `PageViewport.transform`). */
  readonly matrix: Matrix;
  /** The rendered page's size in CSS pixels, after rotation. */
  readonly width: number;
  readonly height: number;
}

/**
 * The transform of one page at a scale (viewport pixels per user unit, `CSS_UNITS` times the zoom factor) with an extra viewer rotation. It reproduces `PageViewport`'s constructor for `rotation`
 * = page `/Rotate` + `viewRotation`, `dontFlip` false and no offset.
 */
export function pageTransform(geometry: PageGeometry, scale: number, viewRotation: number): PageTransform {
  const [x0, y0, x1, y1] = geometry.view;
  const rotation = normalizeRotation(normalizeRotation(geometry.rotate) + normalizeRotation(viewRotation));
  const s = scale * (geometry.userUnit ?? 1);
  const cx = (x1 + x0) / 2;
  const cy = (y1 + y0) / 2;
  let a: number;
  let b: number;
  let c: number;
  let d: number;
  switch (rotation) {
    case 180: [a, b, c, d] = [-1, 0, 0, 1]; break;
    case 90: [a, b, c, d] = [0, 1, 1, 0]; break;
    case 270: [a, b, c, d] = [0, -1, -1, 0]; break;
    default: [a, b, c, d] = [1, 0, 0, -1];
  }
  let offsetX: number;
  let offsetY: number;
  let width: number;
  let height: number;
  if (a === 0) {
    offsetX = Math.abs(cy - y0) * s;
    offsetY = Math.abs(cx - x0) * s;
    width = (y1 - y0) * s;
    height = (x1 - x0) * s;
  } else {
    offsetX = Math.abs(cx - x0) * s;
    offsetY = Math.abs(cy - y0) * s;
    width = (x1 - x0) * s;
    height = (y1 - y0) * s;
  }
  const matrix: Matrix = [a * s, b * s, c * s, d * s, offsetX - a * s * cx - c * s * cy, offsetY - b * s * cx - d * s * cy];
  return { scale: s, rotation, matrix, width, height };
}

/** The size of the rendered page in CSS pixels at a scale and viewer rotation. */
export const viewportSize = (geometry: PageGeometry, scale: number, viewRotation: number): { width: number; height: number } => {
  const { width, height } = pageTransform(geometry, scale, viewRotation);
  return { width, height };
};

/** A page point (user space) to a viewport point (CSS pixels from the rendered page's top-left corner). */
export function pageToViewport(transform: PageTransform, point: Point): [number, number] {
  const [a, b, c, d, e, f] = transform.matrix;
  return [a * point[0] + c * point[1] + e, b * point[0] + d * point[1] + f];
}

/** A viewport point back to a page point (user space). The matrix is always invertible for a positive scale. */
export function viewportToPage(transform: PageTransform, point: Point): [number, number] {
  const [a, b, c, d, e, f] = transform.matrix;
  const det = a * d - b * c;
  if (det === 0) return [Number.NaN, Number.NaN];
  const x = point[0] - e;
  const y = point[1] - f;
  return [(d * x - c * y) / det, (-b * x + a * y) / det];
}

/** A quad in `QuadPoints` order (8 numbers) mapped to viewport pixels, four `[x, y]` corners in the same order. */
export function quadToViewport(transform: PageTransform, quad: readonly number[]): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 0; i + 1 < quad.length && i < 8; i += 2) out.push(pageToViewport(transform, [quad[i], quad[i + 1]]));
  return out;
}

/** The axis-aligned box (in viewport pixels) that covers a quad: where an overlay draws a highlight. */
export function quadViewportRect(transform: PageTransform, quad: readonly number[]): { left: number; top: number; width: number; height: number } {
  const corners = quadToViewport(transform, quad);
  const xs = corners.map((p) => p[0]);
  const ys = corners.map((p) => p[1]);
  const left = Math.min(...xs);
  const top = Math.min(...ys);
  return { left, top, width: Math.max(...xs) - left, height: Math.max(...ys) - top };
}

/**
 * A viewport rectangle (a text-layer client rect, relative to the page element) as a quad in user space, in `QuadPoints` order: the rectangle's top-left, top-right, bottom-left and bottom-right
 * corners as the reader sees them, each mapped back to user space. At rotation 0 that is the PDF's own order (top-left first, y up); at other rotations the quad is the same four corners of the
 * same glyph box, which is what a markup annotation needs.
 */
export function rectToQuad(transform: PageTransform, rect: { left: number; top: number; right: number; bottom: number }): [number, number, number, number, number, number, number, number] {
  const tl = viewportToPage(transform, [rect.left, rect.top]);
  const tr = viewportToPage(transform, [rect.right, rect.top]);
  const bl = viewportToPage(transform, [rect.left, rect.bottom]);
  const br = viewportToPage(transform, [rect.right, rect.bottom]);
  return [tl[0], tl[1], tr[0], tr[1], bl[0], bl[1], br[0], br[1]];
}
