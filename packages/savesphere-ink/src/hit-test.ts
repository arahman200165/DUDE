/**
 * Hit testing for the stroke eraser, the partial eraser and the lasso (PD-221). Geometry works on the stroke's centreline
 * in container space (the stored points with the stroke's transform applied), widened by half the brush size.
 * A uniform-grid bounding-box index keeps queries local to the pointer on pages of thousands of strokes.
 */
import { applyToPoint, meanScale } from './matrix.js';
import { pieceOf } from './limits.js';
import type { InkPoint, PlacedStroke, Vec } from './types.js';

export interface InkBounds {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface HitGeometry {
  id: string;
  /** Centreline in container space. */
  points: Vec[];
  /** Half the brush size, scaled by the transform. */
  halfWidth: number;
  bounds: InkBounds;
}

const worldPoint = (s: PlacedStroke, p: InkPoint): Vec => (s.transform ? applyToPoint(s.transform, p.x, p.y) : [p.x, p.y]);

export function hitGeometry(s: PlacedStroke): HitGeometry {
  const points = s.points.map((p) => worldPoint(s, p));
  const halfWidth = (s.size / 2) * (s.transform ? meanScale(s.transform) : 1);
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const [x, y] of points) {
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  return { id: s.id, points, halfWidth, bounds: { x0: x0 - halfWidth, y0: y0 - halfWidth, x1: x1 + halfWidth, y1: y1 + halfWidth } };
}

export function distToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  const u = l2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2));
  return Math.hypot(px - (ax + u * dx), py - (ay + u * dy));
}

/** Distance between two segments (zero when they cross). */
function segmentDistance(a: Vec, b: Vec, c: Vec, d: Vec): number {
  const o = (p: Vec, q: Vec, r: Vec): number => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  const d1 = o(a, b, c);
  const d2 = o(a, b, d);
  const d3 = o(c, d, a);
  const d4 = o(c, d, b);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return 0;
  return Math.min(distToSegment(a[0], a[1], c[0], c[1], d[0], d[1]), distToSegment(b[0], b[1], c[0], c[1], d[0], d[1]), distToSegment(c[0], c[1], a[0], a[1], b[0], b[1]), distToSegment(d[0], d[1], a[0], a[1], b[0], b[1]));
}

const CELL = 64;
const MAX_SPAN_CELLS = 48;

/** A uniform-grid bounding-box index over strokes. Strokes spanning very many cells are kept in a short always-tested list. */
export class InkIndex {
  private readonly cells = new Map<number, HitGeometry[]>();
  private readonly large: HitGeometry[] = [];
  private readonly all = new Map<string, HitGeometry>();

  constructor(strokes: readonly PlacedStroke[] = []) {
    for (const s of strokes) this.insert(hitGeometry(s));
  }

  get size(): number {
    return this.all.size;
  }

  private static key(cx: number, cy: number): number {
    return (cx + 1048576) * 2097152 + (cy + 1048576);
  }

  insert(g: HitGeometry): void {
    if (g.points.length === 0 || !Number.isFinite(g.bounds.x0 + g.bounds.x1 + g.bounds.y0 + g.bounds.y1)) return;
    this.all.set(g.id, g);
    const cx0 = Math.floor(g.bounds.x0 / CELL);
    const cx1 = Math.floor(g.bounds.x1 / CELL);
    const cy0 = Math.floor(g.bounds.y0 / CELL);
    const cy1 = Math.floor(g.bounds.y1 / CELL);
    if ((cx1 - cx0 + 1) * (cy1 - cy0 + 1) > MAX_SPAN_CELLS * MAX_SPAN_CELLS || Math.abs(cx0) > 1000000 || Math.abs(cx1) > 1000000 || Math.abs(cy0) > 1000000 || Math.abs(cy1) > 1000000) {
      this.large.push(g);
      return;
    }
    for (let cx = cx0; cx <= cx1; cx++) {
      for (let cy = cy0; cy <= cy1; cy++) {
        const k = InkIndex.key(cx, cy);
        const bucket = this.cells.get(k);
        if (bucket) bucket.push(g);
        else this.cells.set(k, [g]);
      }
    }
  }

  /** Strokes whose bounds intersect the rectangle (a superset of the strokes that touch it). */
  query(r: InkBounds): HitGeometry[] {
    const seen = new Set<string>();
    const out: HitGeometry[] = [];
    const take = (g: HitGeometry): void => {
      if (seen.has(g.id)) return;
      seen.add(g.id);
      if (g.bounds.x1 >= r.x0 && g.bounds.x0 <= r.x1 && g.bounds.y1 >= r.y0 && g.bounds.y0 <= r.y1) out.push(g);
    };
    const cx0 = Math.floor(r.x0 / CELL);
    const cx1 = Math.floor(r.x1 / CELL);
    const cy0 = Math.floor(r.y0 / CELL);
    const cy1 = Math.floor(r.y1 / CELL);
    if ((cx1 - cx0 + 1) * (cy1 - cy0 + 1) > MAX_SPAN_CELLS * MAX_SPAN_CELLS) {
      for (const g of this.all.values()) take(g);
      return out;
    }
    for (let cx = cx0; cx <= cx1; cx++) for (let cy = cy0; cy <= cy1; cy++) for (const g of this.cells.get(InkIndex.key(cx, cy)) ?? []) take(g);
    for (const g of this.large) take(g);
    return out;
  }
}

function pathBounds(path: readonly Vec[], r: number): InkBounds {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const [x, y] of path) {
    x0 = Math.min(x0, x);
    x1 = Math.max(x1, x);
    y0 = Math.min(y0, y);
    y1 = Math.max(y1, y);
  }
  return { x0: x0 - r, y0: y0 - r, x1: x1 + r, y1: y1 + r };
}

/** Distance from a stroke's centreline segment `i` to the eraser path (a point, or a polyline of the pointer's movement). */
function segmentToPath(g: HitGeometry, i: number, path: readonly Vec[]): number {
  const a = g.points[i]!;
  const b = g.points[Math.min(i + 1, g.points.length - 1)]!;
  if (path.length === 1) return distToSegment(path[0]![0], path[0]![1], a[0], a[1], b[0], b[1]);
  let d = Infinity;
  for (let k = 0; k < path.length - 1; k++) d = Math.min(d, segmentDistance(a, b, path[k]!, path[k + 1]!));
  return d;
}

/**
 * Stroke eraser: the IDs of strokes the eraser circle of `radius` touches along `path` (one point, or the pointer's
 * movement since the last event). A stroke counts as touched when its centreline comes within `radius` plus half its width.
 */
export function strokesHitByEraser(index: InkIndex, path: readonly Vec[], radius: number): string[] {
  if (path.length === 0) return [];
  const ids: string[] = [];
  for (const g of index.query(pathBounds(path, radius))) {
    const reach = radius + g.halfWidth;
    const n = g.points.length;
    const segments = n === 1 ? 1 : n - 1;
    for (let i = 0; i < segments; i++) {
      if (segmentToPath(g, i, path) <= reach) {
        ids.push(g.id);
        break;
      }
    }
  }
  return ids.sort();
}

export type PartialEraseResult =
  /** The eraser missed the stroke. */
  | { kind: 'none' }
  /** The eraser removed the whole stroke (no surviving piece). */
  | { kind: 'erased' }
  /** The surviving pieces, with new IDs, carrying the stroke's colour, brush, transform and (rebased) timing. */
  | { kind: 'pieces'; pieces: PlacedStroke[] };

/**
 * Partial eraser: cut the stroke where the eraser circle passes and return the surviving runs of points as new strokes.
 * Pieces of fewer than two points are dropped. Hand the result to `InkStore.partialErase`.
 */
export function partialEraseStroke(stroke: PlacedStroke, path: readonly Vec[], radius: number, newId: () => string): PartialEraseResult {
  const g = hitGeometry(stroke);
  const n = g.points.length;
  if (n === 0 || path.length === 0) return { kind: 'none' };
  const reach = radius + g.halfWidth;
  const hitSeg: boolean[] = [];
  const segments = n === 1 ? 1 : n - 1;
  let any = false;
  for (let i = 0; i < segments; i++) {
    const h = segmentToPath(g, i, path) <= reach;
    hitSeg.push(h);
    any = any || h;
  }
  if (!any) return { kind: 'none' };
  const pieces: PlacedStroke[] = [];
  let start = -1;
  const flush = (end: number): void => {
    if (start >= 0 && end > start) {
      const p = pieceOf(stroke, stroke.points.slice(start, end + 1), newId());
      if (stroke.shape) delete p.shape; // a cut shape is no longer that shape
      pieces.push(p);
    }
    start = -1;
  };
  for (let i = 0; i < n - 1; i++) {
    if (hitSeg[i]) flush(i);
    else if (start < 0) start = i;
  }
  flush(n - 1);
  return pieces.length === 0 ? { kind: 'erased' } : { kind: 'pieces', pieces };
}

/** Even-odd point-in-polygon test; the polygon is closed implicitly. */
export function pointInPolygon(x: number, y: number, poly: readonly Vec[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]!;
    const [xj, yj] = poly[j]!;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export interface LassoOptions {
  /** The fraction of a stroke's points that must lie inside the loop to select it (default 0.5; 1 selects only strokes fully inside). */
  minInsideFraction?: number;
}

/** Lasso: the IDs of strokes with at least `minInsideFraction` of their points inside the closed loop. */
export function strokesInLasso(index: InkIndex, loop: readonly Vec[], opt: LassoOptions = {}): string[] {
  if (loop.length < 3) return [];
  const need = opt.minInsideFraction ?? 0.5;
  const ids: string[] = [];
  for (const g of index.query(pathBounds(loop, 0))) {
    let inside = 0;
    for (const [x, y] of g.points) if (pointInPolygon(x, y, loop)) inside++;
    if (inside > 0 && inside / g.points.length >= need) ids.push(g.id);
  }
  return ids.sort();
}

/** The union bounds of strokes, for the lasso's selection box and handles. */
export function selectionBounds(strokes: readonly PlacedStroke[]): InkBounds | undefined {
  let b: InkBounds | undefined;
  for (const s of strokes) {
    const g = hitGeometry(s);
    if (g.points.length === 0) continue;
    b = b ? { x0: Math.min(b.x0, g.bounds.x0), y0: Math.min(b.y0, g.bounds.y0), x1: Math.max(b.x1, g.bounds.x1), y1: Math.max(b.y1, g.bounds.y1) } : { ...g.bounds };
  }
  return b;
}
