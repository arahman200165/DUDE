/**
 * From a text selection in the viewer to a markup anchor (32-SS4, Milestone 977, PD-225, PD-226): the page index, the quads in PDF user space (before `/Rotate` and scale) and the quote with its
 * prefix and suffix. The geometry (`mergeLineRects`, `quoteAround`) is pure and unit-tested; `anchorsFromSelection` is the one DOM-bound function, over the text layer's own spans, so a quad
 * follows the glyphs the reader selected whatever the zoom or rotation (the quads are mapped back through the page's own transform, `coordinates.ts`).
 */
import { ANNOTATION_LIMITS } from '../limits.js';
import type { Anchor, Quad, TextQuote } from '../types.js';
import { rectToQuad, type PageTransform } from './coordinates.js';
import type { PageTextIndex } from './find.js';

export interface ClientRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

const MIN_RECT_PX = 0.5;
const LINE_MERGE_GAP_PX = 3;
const LINE_MERGE_OVERLAP = 0.6;

const contains = (outer: ClientRect, inner: ClientRect): boolean =>
  outer.left <= inner.left + 0.01 && outer.top <= inner.top + 0.01 && outer.right >= inner.right - 0.01 && outer.bottom >= inner.bottom - 0.01;

/** How much of the smaller extent two ranges share, 0 to 1. */
const sharedExtent = (a0: number, a1: number, b0: number, b1: number): number => {
  const shared = Math.min(a1, b1) - Math.max(a0, b0);
  const smaller = Math.min(a1 - a0, b1 - b0);
  return smaller <= 0 ? 0 : Math.max(0, shared / smaller);
};

/**
 * The rectangles of a selection reduced to one per line (or per column, on a rotated page): tiny and degenerate boxes dropped, a box inside another dropped, and two boxes that sit on the same
 * line with at most a few pixels between them joined. At most `ANNOTATION_LIMITS.maxQuadsPerAnnotation` are kept (the rest of a very long selection is cut).
 */
export function mergeLineRects(rects: readonly ClientRect[]): ClientRect[] {
  const usable = rects.filter((r) => Number.isFinite(r.left + r.top + r.right + r.bottom) && r.right - r.left >= MIN_RECT_PX && r.bottom - r.top >= MIN_RECT_PX);
  const kept = usable.filter((r, i) => !usable.some((o, j) => j !== i && contains(o, r) && (!contains(r, o) || j < i)));
  kept.sort((a, b) => a.top - b.top || a.left - b.left);
  const lines: ClientRect[] = [];
  for (const rect of kept) {
    const target = lines.find((line) => {
      const sameRow = sharedExtent(line.top, line.bottom, rect.top, rect.bottom) >= LINE_MERGE_OVERLAP && rect.left <= line.right + LINE_MERGE_GAP_PX && rect.right >= line.left - LINE_MERGE_GAP_PX;
      const sameColumn = sharedExtent(line.left, line.right, rect.left, rect.right) >= LINE_MERGE_OVERLAP && rect.top <= line.bottom + LINE_MERGE_GAP_PX && rect.bottom >= line.top - LINE_MERGE_GAP_PX;
      return sameRow || sameColumn;
    });
    if (target === undefined) lines.push({ ...rect });
    else {
      target.left = Math.min(target.left, rect.left);
      target.top = Math.min(target.top, rect.top);
      target.right = Math.max(target.right, rect.right);
      target.bottom = Math.max(target.bottom, rect.bottom);
    }
  }
  return lines.slice(0, ANNOTATION_LIMITS.maxQuadsPerAnnotation);
}

/** The quote of `[start, end)` in a page's text with its context. Leading and trailing whitespace of the selection is left out of the quote; null for an empty or whitespace-only selection. */
export function quoteAround(pageText: string, start: number, end: number): { quote: TextQuote; start: number; end: number } | null {
  let s = Math.max(0, Math.min(start, end));
  let e = Math.min(pageText.length, Math.max(start, end));
  while (s < e && /\s/.test(pageText[s])) s++;
  while (e > s && /\s/.test(pageText[e - 1])) e--;
  if (e <= s) return null;
  e = Math.min(e, s + ANNOTATION_LIMITS.maxQuoteChars);
  const context = ANNOTATION_LIMITS.maxContextChars;
  return {
    quote: { exact: pageText.slice(s, e), prefix: pageText.slice(Math.max(0, s - context), s), suffix: pageText.slice(e, e + context) },
    start: s,
    end: e,
  };
}

/** What the viewer knows of one rendered page's text layer. */
export interface SelectionPage {
  pageIndex: number;
  /** The page element: the viewport origin. */
  element: HTMLElement;
  textLayer: HTMLElement;
  /** One element per text item, in the order of `index`. */
  textDivs: readonly HTMLElement[];
  index: PageTextIndex;
  transform: PageTransform;
}

/**
 * The offset in a page's text of a range boundary. A boundary inside an item's element maps through the characters before it (child nodes a highlight may have split included); a boundary in the
 * text layer itself or in a marked-content wrapper is "before the first item that starts at or after it" (or the end of the text).
 */
export function textOffsetOfBoundary(page: Pick<SelectionPage, 'textDivs' | 'index'>, node: Node, offset: number): number {
  const doc = node.ownerDocument ?? (node as Document);
  const { textDivs, index } = page;
  const at = textDivs.findIndex((div) => div === node || div.contains(node));
  if (at >= 0 && at < index.itemStarts.length) {
    const probe = doc.createRange();
    probe.setStart(textDivs[at], 0);
    probe.setEnd(node, offset);
    return index.itemStarts[at] + Math.min(probe.toString().length, index.itemLengths[at]);
  }
  const boundary = doc.createRange();
  boundary.setStart(node, offset);
  boundary.collapse(true);
  for (let i = 0; i < textDivs.length && i < index.itemStarts.length; i++) {
    if (boundary.comparePoint(textDivs[i], 0) >= 0) return index.itemStarts[i];
  }
  return index.text.length;
}

/** The part of a selection range inside one page's text layer, or null when the selection does not touch it. */
export function clipRangeToElement(range: Range, element: HTMLElement): Range | null {
  const doc = element.ownerDocument;
  if (!range.intersectsNode(element)) return null;
  const whole = doc.createRange();
  whole.selectNodeContents(element);
  const clipped = range.cloneRange();
  if (range.compareBoundaryPoints(Range.START_TO_START, whole) < 0) clipped.setStart(whole.startContainer, whole.startOffset);
  if (range.compareBoundaryPoints(Range.END_TO_END, whole) > 0) clipped.setEnd(whole.endContainer, whole.endOffset);
  return clipped;
}

/** One anchor per page the selection touches, in page order; pages where nothing but whitespace is selected are skipped. */
export function anchorsFromSelection(selection: Selection | null, pages: readonly SelectionPage[]): Anchor[] {
  if (selection === null || selection.rangeCount === 0 || selection.isCollapsed) return [];
  const range = selection.getRangeAt(0);
  const anchors: Anchor[] = [];
  for (const page of [...pages].sort((a, b) => a.pageIndex - b.pageIndex)) {
    const clipped = clipRangeToElement(range, page.textLayer);
    if (clipped === null || clipped.collapsed) continue;
    const from = textOffsetOfBoundary(page, clipped.startContainer, clipped.startOffset);
    const to = textOffsetOfBoundary(page, clipped.endContainer, clipped.endOffset);
    const quoted = quoteAround(page.index.text, from, to);
    if (quoted === null) continue;
    const origin = page.element.getBoundingClientRect();
    const rects = mergeLineRects(Array.from(clipped.getClientRects(), (r) => ({ left: r.left - origin.left, top: r.top - origin.top, right: r.right - origin.left, bottom: r.bottom - origin.top })));
    if (rects.length === 0) continue;
    anchors.push({ pageIndex: page.pageIndex, quads: rects.map((r): Quad => rectToQuad(page.transform, r)), quote: quoted.quote });
  }
  return anchors;
}
