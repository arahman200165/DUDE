/** The stroke model shared by the codec, the store, the renderer, hit testing and shape fitting. */

export type Tool = 'pen' | 'highlighter';
export type BrushFamily = 'pressure-pen' | 'marker' | 'highlighter';
export type ShapeKind = 'line' | 'arrow' | 'rectangle' | 'ellipse' | 'triangle';

/** A 2D vector or point in container units. */
export type Vec = [number, number];

/** Affine transform [a, b, c, d, e, f] (the CSS and canvas convention: x' = a x + c y + e, y' = b x + d y + f). */
export type Matrix = [number, number, number, number, number, number];

/** One input sample as a pen delivers it, in container units (1 unit = 1 CSS pixel at 100 %). */
export interface InkPoint {
  x: number;
  y: number;
  /** Milliseconds since the stroke's first sample (integer, never decreasing). */
  t: number;
  /** Normalised pressure, 0 to 1. */
  pressure: number;
  /** Tilt in radians, 0 perpendicular to the surface, PI/2 flat. */
  tilt: number;
  /** Orientation in radians, 0 to 2 PI. */
  orientation: number;
}

/** A stroke colour: `auto` (the theme foreground) or `#rrggbb` / `#rrggbbaa`. */
export type InkColor = string;

export interface StrokeMeta {
  id: string;
  tool: Tool;
  brush: BrushFamily;
  /** Brush size in container units. */
  size: number;
  color: InkColor;
  /** Absolute start time in milliseconds (the writing session's clock). */
  startTime: number;
  /** Set when the stroke was snapped to a fitted shape (PD-223); the points are the fitted outline. */
  shape?: ShapeKind;
}

export interface Stroke extends StrokeMeta {
  points: InkPoint[];
}

/** A stroke as written to or read from a store entry: the stroke plus its optional transform. */
export interface PlacedStroke extends Stroke {
  /** Absent means identity. */
  transform?: Matrix;
}
