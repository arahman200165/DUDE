/**
 * The seam between the annotation tools and a page's ink authoring (32-SS4, Milestone 978, PD-219, PD-221, PD-226). The ink controller lives in `@dude-devtools/savesphere-editor` (the package that
 * may import this one, not the reverse), so the tools take it as a factory: the host builds a surface over the page's ink container with the controller it already has, and the tools only
 * lay the container out (in ink space, with a CSS matrix to the viewport), switch its pointer events with the tool and ask it about its selection. A later Android bundle passes its own factory.
 */
import type { InkStore } from '@dude-devtools/savesphere-ink';

export interface InkSelectionBounds {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

/** What the tools need of one page's ink authoring. */
export interface PageInkSurface {
  destroy(): void;
  /** Re-evaluates drawing capability (the tool, the pen and the finger toggle changed). */
  refresh(): void;
  /** The IDs of the strokes the lasso selected. */
  selection(): readonly string[];
  selectionBounds(): InkSelectionBounds | undefined;
  clearSelection(): void;
  /** Deletes the selected strokes (one undo step). */
  deleteSelection(): boolean;
  /** Moves the selected strokes by a vector in ink units (one undo step). */
  moveSelection(dx: number, dy: number): boolean;
  /** Called when the selection changes. */
  subscribe(listener: () => void): () => void;
}

export interface InkSurfaceContext {
  /** The page's ink container: laid out at the page's ink-space size, transformed to the viewport. Pointer events are on while an ink tool is chosen. */
  readonly container: HTMLElement;
  readonly pageIndex: number;
  readonly store: InkStore;
  /** A pointer event's client position in ink units (through the container's current matrix, so zoom and rotation are already undone). Null for a degenerate matrix. */
  mapClientPoint(clientX: number, clientY: number): [number, number] | null;
  /** The pixel ratio for the wet canvas: the display's, times the zoom, capped so the canvas stays a sensible size. */
  pixelRatio(): number;
  /** Whether an ink tool is chosen (the surface ignores pointers otherwise). */
  isActive(): boolean;
  /** Whether the layer accepts writes (the Hub link is live); the surface writes nothing while it does not. */
  isEnabled(): boolean;
}

export type InkSurfaceFactory = (context: InkSurfaceContext) => PageInkSurface;

/** The largest wet canvas a page gets, in pixels. */
export const MAX_WET_PIXELS = 12_000_000;

/** The wet canvas pixel ratio for a container of `width` x `height` ink units: `devicePixelRatio * zoom`, reduced until the canvas fits `MAX_WET_PIXELS`. */
export function wetPixelRatio(devicePixelRatio: number, zoom: number, width: number, height: number): number {
  const wanted = Math.max(1, (Number.isFinite(devicePixelRatio) ? devicePixelRatio : 1) * (Number.isFinite(zoom) ? zoom : 1));
  const cap = Math.sqrt(MAX_WET_PIXELS / Math.max(1, width * height));
  return Math.max(1, Math.min(wanted, cap));
}
