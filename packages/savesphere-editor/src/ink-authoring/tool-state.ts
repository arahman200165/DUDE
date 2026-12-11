import { AUTO_COLOR, BRUSH_DEFINITIONS, isInkColor, type BrushFamily, type InkColor, type PlacedStroke } from '@dude-devtools/savesphere-ink';
import type { InkToolName } from './classify.js';
import { PenTracker } from './pen-tracker.js';
import type { InkScheduler } from './scheduler.js';

export type BrushedTool = 'pen' | 'highlighter';

export interface BrushSetting {
  readonly brush: BrushFamily;
  /** Container units (CSS pixels at 100 %). One of the three `BRUSH_DEFINITIONS[brush].sizes` unless set freely. */
  readonly size: number;
  /** `auto` (the theme foreground) or `#rrggbb[aa]`. */
  readonly color: InkColor;
}

/** An immutable snapshot of the tool state; `InkToolState.get()` returns a new one after every change. */
export interface InkToolSettings {
  readonly tool: InkToolName;
  readonly pen: BrushSetting;
  readonly highlighter: BrushSetting;
  /** The per-device "Draw with finger or mouse" toggle (PD-221), default off. The host persists it per device and restores it with `initial`. */
  readonly drawWithFingerOrMouse: boolean;
  /** Eraser circle radius in container units (both erasers). */
  readonly eraserRadius: number;
  /** Hold the pen still for 500 ms at the end of a stroke to snap it to a shape (PD-223). */
  readonly shapeSnapping: boolean;
  /** A pen has been seen (or the host knows there is one): ink containers become drawing-capable and take `touch-action: none`. */
  readonly penDetected: boolean;
}

export const ERASER_RADIUS_DEFAULT = 8;
export const ERASER_RADIUS_RANGE: readonly [number, number] = [2, 48];
export const BRUSH_SIZE_RANGE: readonly [number, number] = [0.5, 64];

const brushSetting = (brush: BrushFamily): BrushSetting => {
  const d = BRUSH_DEFINITIONS[brush];
  return { brush, size: d.defaultSize, color: d.defaultColor };
};

export const DEFAULT_TOOL_SETTINGS: InkToolSettings = Object.freeze({
  tool: 'pen',
  pen: Object.freeze(brushSetting('pressure-pen')),
  highlighter: Object.freeze(brushSetting('highlighter')),
  drawWithFingerOrMouse: false,
  eraserRadius: ERASER_RADIUS_DEFAULT,
  shapeSnapping: true,
  penDetected: false,
});

const clamp = (v: number, [lo, hi]: readonly [number, number]): number => Math.min(hi, Math.max(lo, v));

export interface InkToolStateOptions {
  /** Starting values, for example the persisted per-device settings. Invalid fields are ignored. */
  initial?: Partial<InkToolSettings>;
  /** The clock of the pen tracker (default `performance.now`). */
  scheduler?: Pick<InkScheduler, 'now'>;
}

/**
 * The ink tool state shared by every ink block of an editor: the selected tool, the pen and highlighter brush, colour and width, the
 * finger toggle, the eraser radius and snapping. A toolbar writes it, the ink blocks read it. It also carries what must be shared
 * between blocks: the pen tracker (palm rejection spans the page) and the ink clipboard (copy in one block, paste in another).
 *
 * Every setter validates and ignores bad input, and notifies subscribers once with the new snapshot. Persist `get()`
 * (per device) and feed it back through `initial`.
 */
export class InkToolState {
  private settings: InkToolSettings;
  private readonly listeners = new Set<(settings: InkToolSettings, previous: InkToolSettings) => void>();
  private clipboardStrokes: readonly PlacedStroke[] = [];
  readonly penTracker: PenTracker;

  constructor(options: InkToolStateOptions = {}) {
    const i = options.initial ?? {};
    let s: InkToolSettings = DEFAULT_TOOL_SETTINGS;
    if (i.pen) s = { ...s, pen: this.validBrush('pen', i.pen, s.pen) };
    if (i.highlighter) s = { ...s, highlighter: this.validBrush('highlighter', i.highlighter, s.highlighter) };
    if (i.tool) s = { ...s, tool: i.tool };
    if (typeof i.drawWithFingerOrMouse === 'boolean') s = { ...s, drawWithFingerOrMouse: i.drawWithFingerOrMouse };
    if (typeof i.eraserRadius === 'number' && Number.isFinite(i.eraserRadius)) s = { ...s, eraserRadius: clamp(i.eraserRadius, ERASER_RADIUS_RANGE) };
    if (typeof i.shapeSnapping === 'boolean') s = { ...s, shapeSnapping: i.shapeSnapping };
    if (typeof i.penDetected === 'boolean') s = { ...s, penDetected: i.penDetected };
    this.settings = s;
    this.penTracker = new PenTracker(options.scheduler ?? { now: () => (typeof performance !== 'undefined' ? performance.now() : Date.now()) }, () => this.setPenDetected(true));
  }

  private validBrush(tool: BrushedTool, given: Partial<BrushSetting>, base: BrushSetting): BrushSetting {
    const families: readonly BrushFamily[] = tool === 'pen' ? ['pressure-pen', 'marker'] : ['highlighter'];
    const brush = given.brush && families.includes(given.brush) ? given.brush : base.brush;
    const size = typeof given.size === 'number' && Number.isFinite(given.size) ? clamp(given.size, BRUSH_SIZE_RANGE) : base.size;
    const color = typeof given.color === 'string' && isInkColor(given.color) ? given.color : base.color;
    return { brush, size, color };
  }

  /** The current settings (an immutable snapshot). */
  get(): InkToolSettings {
    return this.settings;
  }

  /** The brush of a drawing tool. */
  brush(tool: BrushedTool): BrushSetting {
    return this.settings[tool];
  }

  /** Which of the three widths of the tool's brush is selected (0 thin, 1 medium, 2 thick), or -1 for a free size. */
  widthIndex(tool: BrushedTool): number {
    const b = this.settings[tool];
    return BRUSH_DEFINITIONS[b.brush].sizes.indexOf(b.size);
  }

  /** Subscribe to changes. Returns the unsubscribe function. */
  subscribe(listener: (settings: InkToolSettings, previous: InkToolSettings) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private set(next: InkToolSettings): void {
    if (next === this.settings) return;
    const previous = this.settings;
    this.settings = next;
    for (const l of [...this.listeners]) l(next, previous);
  }

  setTool(tool: InkToolName): void {
    if (this.settings.tool !== tool) this.set({ ...this.settings, tool });
  }

  /** Pen: `pressure-pen` or `marker`. The highlighter has one brush. The width index is kept across families. */
  setBrush(tool: BrushedTool, brush: BrushFamily): void {
    const cur = this.settings[tool];
    if (cur.brush === brush) return;
    if (tool === 'pen' ? brush === 'highlighter' : brush !== 'highlighter') return;
    const index = Math.max(0, this.widthIndex(tool));
    this.set({ ...this.settings, [tool]: { ...cur, brush, size: BRUSH_DEFINITIONS[brush].sizes[index]! } });
  }

  /** A free size in container units, clamped to 0.5 to 64. Prefer `setWidthIndex` for the three stock widths. */
  setSize(tool: BrushedTool, size: number): void {
    if (!Number.isFinite(size)) return;
    const cur = this.settings[tool];
    const next = clamp(size, BRUSH_SIZE_RANGE);
    if (next !== cur.size) this.set({ ...this.settings, [tool]: { ...cur, size: next } });
  }

  /** One of the three stock widths of the tool's current brush (0, 1 or 2). */
  setWidthIndex(tool: BrushedTool, index: 0 | 1 | 2): void {
    const sizes = BRUSH_DEFINITIONS[this.settings[tool].brush].sizes;
    if (index >= 0 && index < sizes.length) this.setSize(tool, sizes[index]!);
  }

  /** `auto` or `#rrggbb` or `#rrggbbaa`. Anything else is ignored. */
  setColor(tool: BrushedTool, color: InkColor): void {
    if (!isInkColor(color)) return;
    const cur = this.settings[tool];
    if (cur.color !== color) this.set({ ...this.settings, [tool]: { ...cur, color } });
  }

  setAutoColor(tool: BrushedTool): void {
    this.setColor(tool, AUTO_COLOR);
  }

  setDrawWithFingerOrMouse(on: boolean): void {
    if (this.settings.drawWithFingerOrMouse !== on) this.set({ ...this.settings, drawWithFingerOrMouse: on });
  }

  setEraserRadius(radius: number): void {
    if (!Number.isFinite(radius)) return;
    const next = clamp(radius, ERASER_RADIUS_RANGE);
    if (next !== this.settings.eraserRadius) this.set({ ...this.settings, eraserRadius: next });
  }

  setShapeSnapping(on: boolean): void {
    if (this.settings.shapeSnapping !== on) this.set({ ...this.settings, shapeSnapping: on });
  }

  setPenDetected(on: boolean): void {
    if (this.settings.penDetected !== on) this.set({ ...this.settings, penDetected: on });
  }

  /** The ink clipboard shared by every block of the editor (copied strokes in container space; a paste gives them new IDs). */
  get clipboard(): readonly PlacedStroke[] {
    return this.clipboardStrokes;
  }

  setClipboard(strokes: readonly PlacedStroke[]): void {
    this.clipboardStrokes = strokes;
  }
}
