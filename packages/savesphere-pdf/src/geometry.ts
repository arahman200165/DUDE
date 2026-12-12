import type { Quad } from './types.js';

export interface Bounds {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** The axis-aligned bounds of one quad (the four corners, in any order). */
export function quadBounds(quad: Readonly<Quad>): Bounds {
  const xs = [quad[0], quad[2], quad[4], quad[6]];
  const ys = [quad[1], quad[3], quad[5], quad[7]];
  return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
}

/** The bounds of several quads, or undefined for none. */
export function quadsBounds(quads: readonly Readonly<Quad>[]): Bounds | undefined {
  let out: Bounds | undefined;
  for (const quad of quads) {
    const b = quadBounds(quad);
    out = out === undefined ? b : { x0: Math.min(out.x0, b.x0), y0: Math.min(out.y0, b.y0), x1: Math.max(out.x1, b.x1), y1: Math.max(out.y1, b.y1) };
  }
  return out;
}

/** A quad that covers an axis-aligned rectangle, in the PDF order (top-left, top-right, bottom-left, bottom-right with y up). */
export function quadOfRect(x0: number, y0: number, x1: number, y1: number): Quad {
  const left = Math.min(x0, x1);
  const right = Math.max(x0, x1);
  const bottom = Math.min(y0, y1);
  const top = Math.max(y0, y1);
  return [left, top, right, top, left, bottom, right, bottom];
}
