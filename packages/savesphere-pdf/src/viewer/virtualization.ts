/**
 * Page virtualization for the PDF viewer (32-SS4, Milestone 977, PD-225). The viewer runs from `scrollTop` over prefix sums of the per-page heights; it never uses `IntersectionObserver`, whose
 * callbacks lagged a frame behind programmatic scrolls and stalled the Android spike's scroll test (Milestone 965). Pure: no DOM.
 *
 * `offsets[i]` is the top of page `i` from the top of the scroll content; a page owns the span from its top down to the top of the next page (its height plus the gap below it).
 */
export class PageLayoutIndex {
  private heights: Float64Array;
  private offsets: Float64Array;
  private dirty = true;

  constructor(readonly count: number, defaultHeight: number, readonly gap: number, readonly padding: number) {
    this.heights = new Float64Array(count).fill(Math.max(1, defaultHeight));
    this.offsets = new Float64Array(count + 1);
  }

  /** Sets one page's height; true when it changed. Cheap: the prefix sums are rebuilt on the next read. */
  setHeight(index: number, height: number): boolean {
    if (index < 0 || index >= this.count || !Number.isFinite(height)) return false;
    const next = Math.max(1, height);
    if (this.heights[index] === next) return false;
    this.heights[index] = next;
    this.dirty = true;
    return true;
  }

  /** Replaces every height at once (a zoom or rotation change). */
  setAll(heightOf: (index: number) => number): void {
    for (let i = 0; i < this.count; i++) this.heights[i] = Math.max(1, heightOf(i));
    this.dirty = true;
  }

  heightOf(index: number): number {
    return this.heights[index] ?? 0;
  }

  /** The top of page `index`. */
  offsetOf(index: number): number {
    this.rebuild();
    return this.offsets[Math.min(Math.max(0, index), this.count)];
  }

  /** The height of all content: the padding, every page and the gaps, and the closing padding. */
  get totalHeight(): number {
    this.rebuild();
    return this.count === 0 ? this.padding * 2 : this.offsets[this.count] - this.gap + this.padding;
  }

  /** The page that owns the vertical position `y` (a gap belongs to the page above it; above the first page is page 0; below the last is the last). -1 for no pages. */
  pageAt(y: number): number {
    if (this.count === 0) return -1;
    this.rebuild();
    let lo = 0;
    let hi = this.count - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.offsets[mid] <= y) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  /** The pages that touch `[scrollTop - overscan, scrollTop + viewport + overscan]`, or null for no pages. */
  visibleRange(scrollTop: number, viewportHeight: number, overscan = 0): { first: number; last: number } | null {
    if (this.count === 0) return null;
    const first = this.pageAt(scrollTop - overscan);
    const last = this.pageAt(scrollTop + viewportHeight + overscan);
    return { first, last: Math.max(first, last) };
  }

  /** The page with the most of the viewport (ties go to the earlier page): the "current page" the toolbar shows. */
  currentPage(scrollTop: number, viewportHeight: number): number {
    const range = this.visibleRange(scrollTop, viewportHeight);
    if (range === null) return -1;
    let best = range.first;
    let bestOverlap = -1;
    for (let i = range.first; i <= range.last; i++) {
      const top = this.offsetOf(i);
      const overlap = Math.min(top + this.heights[i], scrollTop + viewportHeight) - Math.max(top, scrollTop);
      if (overlap > bestOverlap) {
        bestOverlap = overlap;
        best = i;
      }
    }
    return best;
  }

  private rebuild(): void {
    if (!this.dirty) return;
    let y = this.padding;
    for (let i = 0; i < this.count; i++) {
      this.offsets[i] = y;
      y += this.heights[i] + this.gap;
    }
    this.offsets[this.count] = y;
    this.dirty = false;
  }
}

/** The zoom steps of the toolbar (1 is 100 %). */
export const ZOOM_STEPS: readonly number[] = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5];

/** The next step above (or below) a zoom factor, clamped to the steps; a factor between steps moves to the nearest step in that direction. */
export function stepZoom(zoom: number, direction: 1 | -1): number {
  const epsilon = 1e-3;
  if (direction === 1) return ZOOM_STEPS.find((step) => step > zoom + epsilon) ?? ZOOM_STEPS[ZOOM_STEPS.length - 1];
  for (let i = ZOOM_STEPS.length - 1; i >= 0; i--) if (ZOOM_STEPS[i] < zoom - epsilon) return ZOOM_STEPS[i];
  return ZOOM_STEPS[0];
}

export const clampZoom = (zoom: number, min = ZOOM_STEPS[0], max = ZOOM_STEPS[ZOOM_STEPS.length - 1]): number => (Number.isFinite(zoom) ? Math.min(max, Math.max(min, zoom)) : 1);

/** The zoom factor that makes a page (its un-zoomed rotated size in CSS pixels at 100 %) fit the frame. `fit-width` ignores the height. */
export function fitZoom(mode: 'fit-width' | 'fit-page', pageWidth100: number, pageHeight100: number, frameWidth: number, frameHeight: number, padding: number): number {
  const byWidth = (frameWidth - padding * 2) / Math.max(1, pageWidth100);
  if (mode === 'fit-width') return clampZoom(byWidth);
  const byHeight = (frameHeight - padding * 2) / Math.max(1, pageHeight100);
  return clampZoom(Math.min(byWidth, byHeight));
}
