import type { InkPoint } from '@dude-devtools/savesphere-ink';
import type { ToPdfMessage } from './bridge.js';

/**
 * The pure half of the Android PDF page (32-SS4, Milestone 979, PD-222, PD-225): which page the native wet layer covers, the rect it is given, and how a stroke native finished (in the WebView's CSS
 * pixels, relative to that rect) becomes a stroke in the page's ink space (1/96 inch, un-rotated page, top-left origin). No DOM and no Yjs, so a node spec pins every rule.
 */
export interface RectLike {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface ClippedRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** The part of `page` inside `view`, or null when less than one CSS pixel in either direction is visible. */
export function clipRect(page: RectLike, view: RectLike): ClippedRect | null {
  const left = Math.max(page.left, view.left);
  const top = Math.max(page.top, view.top);
  const right = Math.min(page.left + page.width, view.left + view.width);
  const bottom = Math.min(page.top + page.height, view.top + view.height);
  if (!(right - left >= 1) || !(bottom - top >= 1)) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

export interface InkPageCandidate {
  readonly pageIndex: number;
  readonly rect: RectLike;
}

/**
 * The page the wet layer covers: the page the pen last hovered while it is still on screen, else the page with the most visible area (ties go to the lower page). Null when no page is visible.
 * Only one page is covered at a time (the native view has one rect); a stroke that starts on another page waits for the next report, which follows the pen's hover.
 */
export function pickInkPage(candidates: readonly InkPageCandidate[], view: RectLike, hovered: number | null): { pageIndex: number; rect: ClippedRect } | null {
  let best: { pageIndex: number; rect: ClippedRect; area: number } | null = null;
  for (const candidate of candidates) {
    const rect = clipRect(candidate.rect, view);
    if (rect === null) continue;
    if (hovered !== null && candidate.pageIndex === hovered) return { pageIndex: candidate.pageIndex, rect };
    const area = rect.width * rect.height;
    if (best === null || area > best.area || (area === best.area && candidate.pageIndex < best.pageIndex)) best = { pageIndex: candidate.pageIndex, rect, area };
  }
  return best === null ? null : { pageIndex: best.pageIndex, rect: best.rect };
}

/** The page's CSS pixels per ink unit, measured through the container's own mapping (so a rotated page and a fit-width zoom are both right). Null for a degenerate mapping. */
export function zoomThrough(map: (clientX: number, clientY: number) => readonly [number, number] | null): number | null {
  const a = map(0, 0);
  const b = map(100, 0);
  const c = map(0, 100);
  if (a === null || b === null || c === null) return null;
  const dx = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const dy = Math.hypot(c[0] - a[0], c[1] - a[1]);
  if (!(dx > 0) || !(dy > 0)) return null;
  const inkPerPixel = (dx + dy) / 200;
  return 1 / inkPerPixel;
}

export type NativeStrokeMessage = Extract<ToPdfMessage, { type: 'ink-stroke-columns' }>;

/**
 * The stroke's samples in ink space. `origin` is the rect native was given (the stroke's x and y are relative to it, in CSS pixels); `map` takes a client position to ink units through the page's
 * current matrix. The width is native's width in CSS pixels divided by the page's CSS pixels per ink unit, so the dry stroke is as wide on screen as the wet one was. Null when a point does not map.
 */
export function strokeToInk(message: NativeStrokeMessage, origin: { readonly x: number; readonly y: number }, map: (clientX: number, clientY: number) => readonly [number, number] | null, zoom: number): { points: InkPoint[]; size: number } | null {
  if (!(zoom > 0) || !Number.isFinite(zoom)) return null;
  const points: InkPoint[] = [];
  for (let i = 0; i < message.count; i++) {
    const at = map(origin.x + message.x[i]!, origin.y + message.y[i]!);
    if (at === null || !Number.isFinite(at[0]) || !Number.isFinite(at[1])) return null;
    points.push({
      x: at[0],
      y: at[1],
      t: message.t[i]!,
      pressure: message.pressure[i]!,
      // Native clamps in float32, which can exceed the exact bounds by a hair.
      tilt: Math.min(Math.PI / 2, message.tilt[i]!),
      orientation: Math.min(2 * Math.PI, message.orientation[i]!),
    });
  }
  return { points, size: Math.min(256, Math.max(0.1, message.size / zoom)) };
}

/** The forwarded eraser samples of the stylus side button, in ink units. */
export function pointerToInk(origin: { readonly x: number; readonly y: number }, x: readonly number[], y: readonly number[], map: (clientX: number, clientY: number) => readonly [number, number] | null): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let i = 0; i < x.length; i++) {
    const at = map(origin.x + x[i]!, origin.y + y[i]!);
    if (at !== null && Number.isFinite(at[0]) && Number.isFinite(at[1])) out.push([at[0], at[1]]);
  }
  return out;
}

/** A random ID of the model's alphabet (`A-Za-z0-9_-`, 1 to 40 characters) without `crypto.randomUUID`, which a non-secure `about:blank` page does not have. */
export function randomAnnotationId(bytes: (count: number) => Uint8Array): string {
  return Array.from(bytes(16), b => b.toString(16).padStart(2, '0')).join('');
}
