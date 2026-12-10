export type Tool = 'pen' | 'highlighter';
export type BrushFamily = 'pressure-pen' | 'marker' | 'highlighter';

/** One raw input sample as the S Pen delivers it, in container units (1 unit = 1 CSS px at 100%). */
export interface InkPoint {
  x: number;
  y: number;
  /** Milliseconds since the stroke's first sample (integer). */
  t: number;
  /** Normalised pressure 0..1 (S Pen has 4096 levels). */
  pressure: number;
  /** Tilt in radians, 0 = perpendicular to the screen, PI/2 = flat. */
  tilt: number;
  /** Orientation in radians 0..2PI. */
  orientation: number;
}

export interface StrokeMeta {
  id: string;
  tool: Tool;
  brush: BrushFamily;
  /** Brush size in container units. */
  size: number;
  /** 'auto' (theme foreground) or '#rrggbb' / '#rrggbbaa'. */
  color: string;
  /** Absolute start time in ms (monotonic clock of the writing session). */
  startTime: number;
  /** Optional affine transform [a, b, c, d, e, f]. */
  transform?: [number, number, number, number, number, number];
  /** Ground truth for the shapes fixture. */
  truth?: string;
}

export interface Stroke extends StrokeMeta {
  points: InkPoint[];
}

export interface Fixture {
  format: 'ss4-ink-fixture/1';
  name: string;
  seed: number;
  width: number;
  height: number;
  /** Pages in a multi-page note; strokes carry `page`. */
  pages?: number;
  sampleHz: number;
  pointOrder: ['x', 'y', 't', 'pressure', 'tilt', 'orientation'];
  strokes: (StrokeMeta & { page?: number; pts: number[] })[];
}

export const POINT_STRIDE = 6;

export function flatten(points: InkPoint[]): number[] {
  const out: number[] = new Array(points.length * POINT_STRIDE);
  let o = 0;
  for (const p of points) {
    out[o++] = p.x;
    out[o++] = p.y;
    out[o++] = p.t;
    out[o++] = p.pressure;
    out[o++] = p.tilt;
    out[o++] = p.orientation;
  }
  return out;
}

export function unflatten(pts: number[]): InkPoint[] {
  const out: InkPoint[] = [];
  for (let i = 0; i < pts.length; i += POINT_STRIDE) {
    out.push({ x: pts[i]!, y: pts[i + 1]!, t: pts[i + 2]!, pressure: pts[i + 3]!, tilt: pts[i + 4]!, orientation: pts[i + 5]! });
  }
  return out;
}
