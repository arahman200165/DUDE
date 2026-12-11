import { drawInkPaths, type InkBounds, type InkCanvasContext, type InkPath, type Vec } from '@dude-devtools/savesphere-ink';

/** The slice of `CanvasRenderingContext2D` the wet layer draws with (the ink renderer's context plus clearing, transforms and outlines). */
export interface WetContext extends InkCanvasContext {
  clearRect(x: number, y: number, width: number, height: number): void;
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void;
  setLineDash(segments: number[]): void;
  stroke(): void;
  strokeStyle: unknown;
  lineWidth: number;
}

/** A 2D context with `desynchronized: true` (low-latency presentation, PD-221), or null where there is no canvas (a test DOM). */
export function createWetContext(canvas: HTMLCanvasElement): WetContext | null {
  try {
    return (canvas.getContext('2d', { desynchronized: true, alpha: true }) as WetContext | null) ?? null;
  } catch {
    return null;
  }
}

export const SELECTION_HANDLE_SIZE = 10;

/**
 * The wet canvas laid over the dry SVG of an ink container. The wet stroke is drawn here from the pointer handler; the selection box
 * and the lasso loop use it too. Container space is CSS pixels, so the context is scaled by the device pixel ratio once per resize
 * and every caller draws in container units. Pointer events pass through it (`pointer-events: none`).
 */
export class WetLayer {
  private canvasEl: HTMLCanvasElement | null = null;
  private ctx: WetContext | null = null;
  private cssWidth = 0;
  private cssHeight = 0;
  private ratio = 1;

  constructor(private readonly container: HTMLElement) {}

  get canvas(): HTMLCanvasElement | null {
    return this.canvasEl;
  }

  private ensure(): WetContext | null {
    if (!this.canvasEl) {
      const doc = this.container.ownerDocument;
      const canvas = doc.createElement('canvas');
      canvas.className = 'dude-ink-wet';
      canvas.setAttribute('aria-hidden', 'true');
      const s = canvas.style;
      s.position = 'absolute';
      s.left = '0';
      s.top = '0';
      s.width = '100%';
      s.height = '100%';
      s.pointerEvents = 'none';
      this.container.appendChild(canvas);
      this.canvasEl = canvas;
      this.ctx = createWetContext(canvas);
    }
    return this.ctx;
  }

  /** Match the backing store to the container's CSS size and the display's pixel ratio. Cheap when nothing changed. */
  resize(cssWidth: number, cssHeight: number, devicePixelRatio: number): void {
    const ctx = this.ensure();
    const canvas = this.canvasEl!;
    const w = Math.max(1, Math.round(cssWidth));
    const h = Math.max(1, Math.round(cssHeight));
    const dpr = devicePixelRatio > 0 ? devicePixelRatio : 1;
    if (w === this.cssWidth && h === this.cssHeight && dpr === this.ratio) return;
    this.cssWidth = w;
    this.cssHeight = h;
    this.ratio = dpr;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx?.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  clear(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvasEl!.width, this.canvasEl!.height);
    ctx.restore();
  }

  /** Fill prepared stroke paths (one fill per stroke, so a translucent highlighter never darkens itself). */
  paths(paths: readonly InkPath[]): void {
    const ctx = this.ensure();
    if (ctx && paths.length > 0) drawInkPaths(ctx, paths);
  }

  /** A dashed open polyline (the lasso loop being drawn). */
  loop(points: readonly Vec[], color: string): void {
    const ctx = this.ensure();
    if (!ctx || points.length < 2) return;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5;
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(points[0]![0], points[0]![1]);
    for (let i = 1; i < points.length; i++) ctx.lineTo(points[i]![0], points[i]![1]);
    ctx.stroke();
    ctx.restore();
  }

  /** The selection box: a dashed rectangle with a square resize handle at its bottom-right corner. */
  selection(bounds: InkBounds, color: string): void {
    const ctx = this.ensure();
    if (!ctx) return;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.globalAlpha = 1;
    ctx.lineWidth = 1.5;
    ctx.setLineDash([6, 4]);
    ctx.beginPath();
    ctx.moveTo(bounds.x0, bounds.y0);
    ctx.lineTo(bounds.x1, bounds.y0);
    ctx.lineTo(bounds.x1, bounds.y1);
    ctx.lineTo(bounds.x0, bounds.y1);
    ctx.closePath();
    ctx.stroke();
    ctx.setLineDash([]);
    const h = SELECTION_HANDLE_SIZE / 2;
    ctx.beginPath();
    ctx.moveTo(bounds.x1 - h, bounds.y1 - h);
    ctx.lineTo(bounds.x1 + h, bounds.y1 - h);
    ctx.lineTo(bounds.x1 + h, bounds.y1 + h);
    ctx.lineTo(bounds.x1 - h, bounds.y1 + h);
    ctx.closePath();
    ctx.fill('nonzero');
    ctx.restore();
  }

  destroy(): void {
    this.canvasEl?.remove();
    this.canvasEl = null;
    this.ctx = null;
  }
}
