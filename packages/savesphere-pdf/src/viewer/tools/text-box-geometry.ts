/**
 * Text-box geometry under rotation and zoom (32-SS4, Milestone 978, PD-226). Pure math. A text box is stored in PDF user space as `{x, y, width, height}`: the corner `(x, y)` is its top-left
 * corner in the page's own orientation and the box covers `[x, x + width] x [y - height, y]` (y is up). The viewer draws it rotated with the page, so on a rotated page the box and its text turn
 * with the page. Every operation here takes viewport pixels (CSS pixels from the page element's top-left corner) and the page's current `PageTransform`, and answers in user space, so a move or a
 * resize is the same gesture at any zoom and any rotation.
 */
import { ANNOTATION_LIMITS } from '../../limits.js';
import type { TextBoxRect } from '../../types.js';
import { pageToViewport, viewportToPage, type PageTransform, type Point } from '../coordinates.js';
import { viewportDeltaToUser } from './page-space.js';

export type BoxHandle = 'nw' | 'ne' | 'se' | 'sw';
export type BoxPart = BoxHandle | 'edge' | 'inside';

/** The smallest box a gesture produces, in user-space units (the model's own minimum is 1). */
export const MIN_TEXT_BOX_SIZE = 12;
/** The box a plain click on the page creates, in user-space units. */
export const DEFAULT_TEXT_BOX_SIZE = { width: 180, height: 36 } as const;
/** A drag shorter than this (viewport pixels, both axes) is a click. */
export const CLICK_DRAG_THRESHOLD_PX = 6;

export interface BoxViewport {
  /** The box's centre in viewport pixels. */
  readonly centre: readonly [number, number];
  /** Its size in viewport pixels, before the page rotation is applied (the size of the box in its own orientation). */
  readonly width: number;
  readonly height: number;
  /** The CSS rotation to draw it with: the page's total rotation. */
  readonly rotation: 0 | 90 | 180 | 270;
  /** The axis-aligned box it covers in the viewport. */
  readonly bounds: { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number };
}

export function boxCornersUser(rect: TextBoxRect): [number, number][] {
  return [
    [rect.x, rect.y],
    [rect.x + rect.width, rect.y],
    [rect.x + rect.width, rect.y - rect.height],
    [rect.x, rect.y - rect.height],
  ];
}

export function boxViewport(transform: PageTransform, rect: TextBoxRect): BoxViewport {
  const corners = boxCornersUser(rect).map((p) => pageToViewport(transform, p));
  const xs = corners.map((p) => p[0]);
  const ys = corners.map((p) => p[1]);
  const bounds = { left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) };
  return {
    centre: [(bounds.left + bounds.right) / 2, (bounds.top + bounds.bottom) / 2],
    width: rect.width * transform.scale,
    height: rect.height * transform.scale,
    rotation: transform.rotation,
    bounds,
  };
}

/** The point in the box's own (unrotated, top-left origin, viewport pixel) frame. */
export function viewportToBoxLocal(view: BoxViewport, point: Point): [number, number] {
  const dx = point[0] - view.centre[0];
  const dy = point[1] - view.centre[1];
  // Undo the clockwise page rotation.
  let x: number;
  let y: number;
  switch (view.rotation) {
    case 90: [x, y] = [dy, -dx]; break;
    case 180: [x, y] = [-dx, -dy]; break;
    case 270: [x, y] = [-dy, dx]; break;
    default: [x, y] = [dx, dy];
  }
  return [x + view.width / 2, y + view.height / 2];
}

/** Which part of the box (if any) is under a viewport point: a corner handle first, then the edge strip, then the inside. */
export function hitTestBox(transform: PageTransform, rect: TextBoxRect, point: Point, options: { handlePx?: number; edgePx?: number; padPx?: number } = {}): BoxPart | null {
  const handle = options.handlePx ?? 12;
  const edge = options.edgePx ?? 6;
  const pad = options.padPx ?? 3;
  const view = boxViewport(transform, rect);
  const [lx, ly] = viewportToBoxLocal(view, point);
  const corners: Array<[BoxHandle, number, number]> = [
    ['nw', 0, 0],
    ['ne', view.width, 0],
    ['se', view.width, view.height],
    ['sw', 0, view.height],
  ];
  for (const [name, cx, cy] of corners) if (Math.abs(lx - cx) <= handle / 2 + pad && Math.abs(ly - cy) <= handle / 2 + pad) return name;
  if (lx < -pad || ly < -pad || lx > view.width + pad || ly > view.height + pad) return null;
  const inner = lx > edge && ly > edge && lx < view.width - edge && ly < view.height - edge;
  return inner ? 'inside' : 'edge';
}

/** Moves a box by a viewport-pixel drag. */
export function moveRect(rect: TextBoxRect, deltaViewport: Point, transform: PageTransform): TextBoxRect {
  const [du, dv] = viewportDeltaToUser(transform, deltaViewport);
  return { ...rect, x: rect.x + du, y: rect.y + dv };
}

/** Resizes a box by dragging one corner a viewport-pixel distance; the opposite corner stays where it is and the box never gets smaller than `min`. */
export function resizeRect(rect: TextBoxRect, handle: BoxHandle, deltaViewport: Point, transform: PageTransform, min = MIN_TEXT_BOX_SIZE): TextBoxRect {
  const [du, dv] = viewportDeltaToUser(transform, deltaViewport);
  // Box space: right and down are positive.
  const bx = du;
  const by = -dv;
  const west = handle === 'nw' || handle === 'sw';
  const north = handle === 'nw' || handle === 'ne';
  const right = rect.x + rect.width;
  const bottom = rect.y - rect.height;
  let width = rect.width + (west ? -bx : bx);
  let height = rect.height + (north ? -by : by);
  width = Math.min(ANNOTATION_LIMITS.maxBoxSize, Math.max(min, width));
  height = Math.min(ANNOTATION_LIMITS.maxBoxSize, Math.max(min, height));
  return { x: west ? right - width : rect.x, y: north ? bottom + height : rect.y, width, height };
}

/** The rectangle a drag from `a` to `b` (viewport pixels) makes, or a default box centred on the click when the drag is too short to be one. */
export function rectFromDrag(a: Point, b: Point, transform: PageTransform, defaults: { width: number; height: number } = DEFAULT_TEXT_BOX_SIZE): TextBoxRect {
  const click = Math.abs(a[0] - b[0]) < CLICK_DRAG_THRESHOLD_PX && Math.abs(a[1] - b[1]) < CLICK_DRAG_THRESHOLD_PX;
  const pa = viewportToPage(transform, a);
  if (click) return { x: pa[0] - defaults.width / 2, y: pa[1] + defaults.height / 2, width: defaults.width, height: defaults.height };
  const pb = viewportToPage(transform, b);
  return {
    x: Math.min(pa[0], pb[0]),
    y: Math.max(pa[1], pb[1]),
    width: Math.max(MIN_TEXT_BOX_SIZE, Math.abs(pa[0] - pb[0])),
    height: Math.max(MIN_TEXT_BOX_SIZE, Math.abs(pa[1] - pb[1])),
  };
}

/** Pulls a box back so its centre stays on the page (`view` is the page's crop box in user space). */
export function keepOnPage(rect: TextBoxRect, view: readonly [number, number, number, number]): TextBoxRect {
  const cx = Math.min(view[2], Math.max(view[0], rect.x + rect.width / 2));
  const cy = Math.min(view[3], Math.max(view[1], rect.y - rect.height / 2));
  return { ...rect, x: cx - rect.width / 2, y: cy + rect.height / 2 };
}

/** The font size on screen, in CSS pixels. */
export const fontPixels = (fontSize: number, transform: PageTransform): number => fontSize * transform.scale;
