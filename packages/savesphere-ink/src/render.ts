/**
 * The dry renderer (PD-220): tessellation cached per stroke, a path-list API, drawing to a canvas-like context and SVG
 * output for exports and mirror files. PNG is produced by consumers (a canvas, or a rasterizer over the SVG).
 */
import { parseInkColor, toHex6 } from './color.js';
import { applyToPoint } from './matrix.js';
import { tessellateStroke, type Tessellated } from './tessellate.js';
import type { InkPoint, Matrix, PlacedStroke, Stroke, Vec } from './types.js';

/** The slice of `CanvasRenderingContext2D` the renderer draws with, so tests and Node need no canvas. */
export interface InkCanvasContext {
  save(): void;
  restore(): void;
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  closePath(): void;
  fill(rule?: 'nonzero' | 'evenodd'): void;
  transform(a: number, b: number, c: number, d: number, e: number, f: number): void;
  fillStyle: unknown;
  globalAlpha: number;
}

export interface RenderOptions {
  /** What `auto` resolves to: the theme foreground (default `#000000`). */
  autoColor?: string;
}

/** One stroke ready to draw: outline polygons in stroke space, an opaque colour, an opacity and the stroke's transform. */
export interface InkPath {
  id: string;
  outlines: Vec[][];
  /** `#rrggbb`. */
  color: string;
  /** 0 to 1, from the colour's alpha. */
  opacity: number;
  transform?: Matrix;
  /** Bounds in container space (after the transform): x0, y0, x1, y1. */
  bounds: [number, number, number, number];
}

export interface TessellationStats {
  hits: number;
  misses: number;
}

type TessellateInput = Pick<Stroke, 'brush' | 'size' | 'points'>;

/** Tessellates once per stroke: the cache key is the stroke's `points` array, validated against brush and size. */
export class InkRenderer {
  private readonly cache = new WeakMap<InkPoint[], { brush: string; size: number; tess: Tessellated }>();
  readonly stats: TessellationStats = { hits: 0, misses: 0 };

  tessellate(s: TessellateInput): Tessellated {
    const hit = this.cache.get(s.points);
    if (hit && hit.brush === s.brush && hit.size === s.size) {
      this.stats.hits++;
      return hit.tess;
    }
    this.stats.misses++;
    const tess = tessellateStroke(s);
    this.cache.set(s.points, { brush: s.brush, size: s.size, tess });
    return tess;
  }

  /** Path list for a set of strokes, in the order given (pass `InkStore.strokes()` for drawing order). */
  paths(strokes: readonly PlacedStroke[], opt: RenderOptions = {}): InkPath[] {
    const out: InkPath[] = [];
    for (const s of strokes) {
      const { outlines } = this.tessellate(s);
      if (outlines.every((o) => o.length < 3)) continue;
      const c = parseInkColor(s.color, opt.autoColor);
      const path: InkPath = { id: s.id, outlines, color: toHex6(c), opacity: c.a, bounds: outlineBounds(outlines, s.transform) };
      if (s.transform) path.transform = s.transform;
      out.push(path);
    }
    return out;
  }
}

const shared = new InkRenderer();
/** Path list using the shared cache. */
export const inkPaths = (strokes: readonly PlacedStroke[], opt?: RenderOptions): InkPath[] => shared.paths(strokes, opt);

function outlineBounds(outlines: readonly Vec[][], transform: Matrix | undefined): [number, number, number, number] {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const poly of outlines) {
    for (const p of poly) {
      const [x, y] = transform ? applyToPoint(transform, p[0], p[1]) : p;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  return [x0, y0, x1, y1];
}

export interface DrawOptions {
  /** Skip strokes whose bounds miss this rectangle in container space (the visible area). */
  clip?: { x: number; y: number; width: number; height: number };
}

/** Draw prepared paths to a canvas-like context in container space. One fill per stroke, so a stroke never darkens itself. */
export function drawInkPaths(ctx: InkCanvasContext, paths: readonly InkPath[], opt: DrawOptions = {}): void {
  const clip = opt.clip;
  for (const p of paths) {
    if (clip && (p.bounds[2] < clip.x || p.bounds[0] > clip.x + clip.width || p.bounds[3] < clip.y || p.bounds[1] > clip.y + clip.height)) continue;
    ctx.save();
    if (p.transform) ctx.transform(...p.transform);
    ctx.globalAlpha = p.opacity;
    ctx.fillStyle = p.color;
    ctx.beginPath();
    for (const poly of p.outlines) {
      if (poly.length < 3) continue;
      ctx.moveTo(poly[0]![0], poly[0]![1]);
      for (let i = 1; i < poly.length; i++) ctx.lineTo(poly[i]![0], poly[i]![1]);
      ctx.closePath();
    }
    ctx.fill('nonzero');
    ctx.restore();
  }
}

/** Tessellate (cached) and draw strokes in one call. */
export function drawStrokes(ctx: InkCanvasContext, strokes: readonly PlacedStroke[], opt: RenderOptions & DrawOptions = {}): void {
  drawInkPaths(ctx, inkPaths(strokes, opt), opt);
}

const r2 = (v: number): number => Math.round(v * 100) / 100;

/** SVG path data (`M L Z` per polygon, two decimals) for outline polygons. */
export function outlinesToPathData(outlines: readonly Vec[][]): string {
  let d = '';
  for (const poly of outlines) {
    if (poly.length < 3) continue;
    d += `M${r2(poly[0]![0])} ${r2(poly[0]![1])}`;
    for (let i = 1; i < poly.length; i++) d += `L${r2(poly[i]![0])} ${r2(poly[i]![1])}`;
    d += 'Z';
  }
  return d;
}

export interface SvgOptions extends RenderOptions {
  /** The container-space rectangle to export; defaults to the ink's bounds plus `padding`. */
  viewBox?: { x: number; y: number; width: number; height: number };
  padding?: number;
  /** Output size in px; defaults to the view box size. */
  width?: number;
  height?: number;
  /** A background fill (`#rrggbb`); none by default, so exports are transparent. */
  background?: string;
}

/** Render strokes to an SVG document string. Deterministic: the same strokes give the same bytes. */
export function renderInkSvg(strokes: readonly PlacedStroke[], opt: SvgOptions = {}, renderer: InkRenderer = shared): string {
  const paths = renderer.paths(strokes, opt);
  let vb = opt.viewBox;
  if (!vb) {
    const pad = opt.padding ?? 8;
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const p of paths) {
      x0 = Math.min(x0, p.bounds[0]);
      y0 = Math.min(y0, p.bounds[1]);
      x1 = Math.max(x1, p.bounds[2]);
      y1 = Math.max(y1, p.bounds[3]);
    }
    vb = paths.length === 0 ? { x: 0, y: 0, width: 1, height: 1 } : { x: Math.floor(x0 - pad), y: Math.floor(y0 - pad), width: Math.ceil(x1 - x0 + 2 * pad), height: Math.ceil(y1 - y0 + 2 * pad) };
  }
  const w = opt.width ?? vb.width;
  const h = opt.height ?? vb.height;
  const out: string[] = [`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="${vb.x} ${vb.y} ${vb.width} ${vb.height}">`];
  if (opt.background) out.push(`<rect x="${vb.x}" y="${vb.y}" width="${vb.width}" height="${vb.height}" fill="${opt.background}"/>`);
  for (const p of paths) {
    const d = outlinesToPathData(p.outlines);
    if (!d) continue;
    const op = p.opacity < 1 ? ` fill-opacity="${r2(p.opacity)}"` : '';
    const tf = p.transform ? ` transform="matrix(${p.transform.map((v) => Math.round(v * 1e4) / 1e4).join(' ')})"` : '';
    out.push(`<path d="${d}" fill="${p.color}"${op} fill-rule="nonzero"${tf}/>`);
  }
  out.push('</svg>');
  return out.join('\n');
}
