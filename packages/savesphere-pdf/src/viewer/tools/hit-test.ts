/**
 * Hit testing, lasso and eraser selection over the annotations of one page, and the geometry a markup is drawn with (32-SS4, Milestone 978, PD-226). Pure math over the model's
 * `LayerAnnotation`s and the page's `PageTransform`: everything is in viewport pixels (CSS pixels from the page element's top-left corner), so the same code serves a click, a lasso loop and an
 * eraser pass at any zoom and rotation. Ink has its own hit testing (`InkIndex` in `savesphere-ink`, driven by the ink controller); these functions cover the other kinds, so one lasso or one
 * eraser pass can act on a mix of them.
 */
import type { Anchor, LayerAnnotation, MarkupAnnotation, MarkupKind } from '../../types.js';
import { pageToViewport, quadToViewport, type PageTransform, type Point } from '../coordinates.js';
import { boxViewport, hitTestBox, type BoxPart } from './text-box-geometry.js';

/** The size of a comment's note icon, in CSS pixels (it does not grow with the zoom). */
export const COMMENT_ICON_PX = 18;

export interface ViewportBox {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

const boxOfPoints = (points: readonly (readonly [number, number])[]): ViewportBox => {
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  return { left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) };
};

/** The markup annotations of a page by ID (a comment attaches to one of them). */
export const markupById = (annotations: readonly LayerAnnotation[]): Map<string, MarkupAnnotation> => {
  const map = new Map<string, MarkupAnnotation>();
  for (const a of annotations) if (a.kind === 'highlight' || a.kind === 'underline' || a.kind === 'strikeout') map.set(a.id, a);
  return map;
};

/** The box a markup covers in the viewport (all its quads). */
export function markupViewportBox(transform: PageTransform, anchor: Anchor): ViewportBox {
  return boxOfPoints(anchor.quads.flatMap((quad) => quadToViewport(transform, quad)));
}

/** Where a comment's icon sits: its own point, or the top-right corner of the markup it is attached to. Null for an orphaned comment (its markup is gone and the model kept no point to show). */
export function commentIconBox(transform: PageTransform, comment: Extract<LayerAnnotation, { kind: 'comment' }>, markups: ReadonlyMap<string, MarkupAnnotation>): ViewportBox | null {
  if ('point' in comment.target) {
    const [x, y] = pageToViewport(transform, comment.target.point);
    return { left: x, top: y, right: x + COMMENT_ICON_PX, bottom: y + COMMENT_ICON_PX };
  }
  const host = markups.get(comment.target.annotationId);
  if (host === undefined) return null;
  const box = markupViewportBox(transform, host.anchor);
  return { left: box.right + 2, top: box.top, right: box.right + 2 + COMMENT_ICON_PX, bottom: box.top + COMMENT_ICON_PX };
}

/** The box an annotation occupies in the viewport, or null when it has none to show. */
export function annotationViewportBox(transform: PageTransform, annotation: LayerAnnotation, markups: ReadonlyMap<string, MarkupAnnotation>): ViewportBox | null {
  switch (annotation.kind) {
    case 'highlight':
    case 'underline':
    case 'strikeout':
      return markupViewportBox(transform, annotation.anchor);
    case 'comment':
      return commentIconBox(transform, annotation, markups);
    case 'textbox':
      return boxViewport(transform, annotation.rect).bounds;
  }
}

const inside = (box: ViewportBox, point: Point, pad: number): boolean => point[0] >= box.left - pad && point[0] <= box.right + pad && point[1] >= box.top - pad && point[1] <= box.bottom + pad;

/**
 * The annotation under a viewport point: comment icons first, then text boxes, then markup, and among equals the one made last (the model lists by ID, which `newId` orders by creation, and a
 * later entry draws on top). `pad` widens every target (a finger needs more than a mouse).
 */
export function hitTestAnnotation(annotations: readonly LayerAnnotation[], transform: PageTransform, point: Point, pad = 2): LayerAnnotation | undefined {
  const markups = markupById(annotations);
  const rank = (a: LayerAnnotation): number => (a.kind === 'comment' ? 3 : a.kind === 'textbox' ? 2 : 1);
  let best: LayerAnnotation | undefined;
  for (const annotation of annotations) {
    let hit: boolean;
    if (annotation.kind === 'textbox') hit = hitTestBox(transform, annotation.rect, point, { padPx: pad }) !== null;
    else {
      const box = annotationViewportBox(transform, annotation, markups);
      hit = box !== null && inside(box, point, pad);
    }
    if (hit && (best === undefined || rank(annotation) >= rank(best))) best = annotation;
  }
  return best;
}

/** The part of a text box under a point (a handle, the edge strip or the inside), or null. */
export const textBoxPartAt = (annotation: LayerAnnotation, transform: PageTransform, point: Point): BoxPart | null =>
  annotation.kind === 'textbox' ? hitTestBox(transform, annotation.rect, point) : null;

/** Even-odd point-in-polygon. */
export function pointInPolygon(point: Point, polygon: readonly Point[]): boolean {
  let inPolygon = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, yi] = polygon[i]!;
    const [xj, yj] = polygon[j]!;
    if (yi > point[1] !== yj > point[1] && point[0] < ((xj - xi) * (point[1] - yi)) / (yj - yi) + xi) inPolygon = !inPolygon;
  }
  return inPolygon;
}

/** The annotations a lasso loop selects: those whose centre is inside the loop (a loop of fewer than three points selects nothing). IDs in the model's order. */
export function annotationsInLasso(annotations: readonly LayerAnnotation[], transform: PageTransform, loop: readonly Point[]): string[] {
  if (loop.length < 3) return [];
  const markups = markupById(annotations);
  const ids: string[] = [];
  for (const annotation of annotations) {
    const box = annotationViewportBox(transform, annotation, markups);
    if (box === null) continue;
    if (pointInPolygon([(box.left + box.right) / 2, (box.top + box.bottom) / 2], loop)) ids.push(annotation.id);
  }
  return ids;
}

const distanceToBox = (box: ViewportBox, point: Point): number => {
  const dx = Math.max(box.left - point[0], 0, point[0] - box.right);
  const dy = Math.max(box.top - point[1], 0, point[1] - box.bottom);
  return Math.hypot(dx, dy);
};

/** The annotations an eraser circle touches. A text box is erased only from its edge strip or a corner, so wiping across the text of a box (or a pass that merely crosses its interior) keeps it. */
export function annotationsHitByEraser(annotations: readonly LayerAnnotation[], transform: PageTransform, centre: Point, radiusPx: number): string[] {
  const markups = markupById(annotations);
  const ids: string[] = [];
  for (const annotation of annotations) {
    if (annotation.kind === 'textbox') {
      const part = hitTestBox(transform, annotation.rect, centre, { padPx: radiusPx });
      if (part !== null && part !== 'inside') ids.push(annotation.id);
      continue;
    }
    const box = annotationViewportBox(transform, annotation, markups);
    if (box !== null && distanceToBox(box, centre) <= radiusPx) ids.push(annotation.id);
  }
  return ids;
}

// ---- Drawing a markup -----------------------------------------------------------------------------------------------------------------------------------

export type MarkupShape =
  | { readonly type: 'polygon'; readonly points: [number, number][] }
  | { readonly type: 'line'; readonly from: [number, number]; readonly to: [number, number] };

/**
 * What to draw for a markup annotation, in viewport pixels. A quad is stored in `QuadPoints` order (top-left, top-right, bottom-left, bottom-right of the glyph box as the writer saw it), so
 * the underline runs along the bottom edge (third to fourth corner) and the strike-out along the middle, whatever rotation the page is shown at now: the line stays on the same side of the
 * same glyphs.
 */
export function markupShapes(transform: PageTransform, anchor: Anchor, kind: MarkupKind): MarkupShape[] {
  return anchor.quads.map((quad): MarkupShape => {
    const [tl, tr, bl, br] = [0, 2, 4, 6].map((i) => pageToViewport(transform, [quad[i]!, quad[i + 1]!]));
    if (kind === 'underline') return { type: 'line', from: bl!, to: br! };
    if (kind === 'strikeout') return { type: 'line', from: [(tl![0] + bl![0]) / 2, (tl![1] + bl![1]) / 2], to: [(tr![0] + br![0]) / 2, (tr![1] + br![1]) / 2] };
    return { type: 'polygon', points: [tl!, tr!, br!, bl!] };
  });
}
