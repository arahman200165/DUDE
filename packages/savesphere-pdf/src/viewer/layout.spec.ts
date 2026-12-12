import { describe, expect, it } from 'vitest';
import { normalizeRotation, pageToViewport, pageTransform, quadViewportRect, rectToQuad, viewportToPage } from './coordinates.js';
import { PageLayoutIndex, ZOOM_STEPS, clampZoom, fitZoom, stepZoom } from './virtualization.js';

describe('PageLayoutIndex (prefix sums, Milestone 977)', () => {
  it('computes offsets and the total from heights, gaps and padding', () => {
    const layout = new PageLayoutIndex(3, 100, 10, 8);
    expect([0, 1, 2].map((i) => layout.offsetOf(i))).toEqual([8, 118, 228]);
    expect(layout.totalHeight).toBe(8 + 100 + 10 + 100 + 10 + 100 + 8);
    layout.setHeight(1, 200);
    expect([0, 1, 2].map((i) => layout.offsetOf(i))).toEqual([8, 118, 328]);
    expect(layout.setHeight(1, 200)).toBe(false);
  });

  it('finds the page at a position, with gaps belonging to the page above', () => {
    const layout = new PageLayoutIndex(4, 100, 10, 8);
    expect(layout.pageAt(-50)).toBe(0);
    expect(layout.pageAt(8)).toBe(0);
    expect(layout.pageAt(117)).toBe(0);
    expect(layout.pageAt(118)).toBe(1);
    expect(layout.pageAt(10_000)).toBe(3);
    expect(new PageLayoutIndex(0, 100, 10, 8).pageAt(5)).toBe(-1);
  });

  it('returns the visible range with overscan and the page holding most of the viewport', () => {
    const layout = new PageLayoutIndex(10, 100, 10, 0);
    expect(layout.visibleRange(0, 150)).toEqual({ first: 0, last: 1 });
    expect(layout.visibleRange(220, 100)).toEqual({ first: 2, last: 2 });
    expect(layout.visibleRange(220, 100, 110)).toEqual({ first: 1, last: 3 });
    expect(layout.currentPage(0, 150)).toBe(0);
    expect(layout.currentPage(60, 150)).toBe(1);
    expect(layout.currentPage(105, 80)).toBe(1);
  });

  it('copes with pages of different heights and a bulk update', () => {
    const layout = new PageLayoutIndex(5, 50, 0, 0);
    layout.setAll((i) => (i + 1) * 100);
    expect([0, 1, 2, 3, 4].map((i) => layout.offsetOf(i))).toEqual([0, 100, 300, 600, 1000]);
    expect(layout.pageAt(599)).toBe(2);
    expect(layout.pageAt(600)).toBe(3);
    expect(layout.totalHeight).toBe(1500);
  });

  it('never grows past what the heights say for a very large document and stays fast', () => {
    const layout = new PageLayoutIndex(10_000, 800, 8, 8);
    const started = Date.now();
    for (let i = 0; i < 200; i++) layout.pageAt(i * 40_000);
    expect(layout.pageAt(layout.totalHeight)).toBe(9_999);
    expect(Date.now() - started).toBeLessThan(500);
  });
});

describe('zoom helpers', () => {
  it('steps between the standard zoom levels and clamps', () => {
    expect(stepZoom(1, 1)).toBe(1.1);
    expect(stepZoom(1, -1)).toBe(0.9);
    expect(stepZoom(1.05, 1)).toBe(1.1);
    expect(stepZoom(1.05, -1)).toBe(1);
    expect(stepZoom(5, 1)).toBe(5);
    expect(stepZoom(0.25, -1)).toBe(0.25);
    expect(clampZoom(99)).toBe(ZOOM_STEPS[ZOOM_STEPS.length - 1]);
    expect(clampZoom(Number.NaN)).toBe(1);
  });

  it('fits width and page to the frame', () => {
    expect(fitZoom('fit-width', 816, 1056, 1000, 400, 8)).toBeCloseTo((1000 - 16) / 816, 6);
    expect(fitZoom('fit-page', 816, 1056, 1000, 600, 8)).toBeCloseTo((600 - 16) / 1056, 6);
  });
});

describe('page coordinates (user space and viewport, Milestone 977)', () => {
  const geometry = { view: [0, 0, 600, 400] as const, rotate: 0 };

  it('maps a point at every rotation and inverts it', () => {
    expect(pageToViewport(pageTransform(geometry, 1, 0), [0, 0])).toEqual([0, 400]);
    expect(pageToViewport(pageTransform(geometry, 1, 0), [600, 400])).toEqual([600, 0]);
    const rotated = pageTransform(geometry, 2, 90);
    expect([rotated.width, rotated.height]).toEqual([800, 1200]);
    // The page's top-left (user space 0,400) is at the top-right of a page rotated a quarter turn clockwise.
    expect(pageToViewport(rotated, [0, 400])).toEqual([800, 0]);
    for (const rotation of [0, 90, 180, 270]) {
      const t = pageTransform({ view: [10, 20, 310, 420], rotate: 90 }, 1.25, rotation);
      const back = viewportToPage(t, pageToViewport(t, [123.5, 77.25]));
      expect(back[0]).toBeCloseTo(123.5, 9);
      expect(back[1]).toBeCloseTo(77.25, 9);
    }
  });

  it('adds the page /Rotate to the viewer rotation and normalizes', () => {
    expect(pageTransform({ ...geometry, rotate: 90 }, 1, 90).rotation).toBe(180);
    expect(pageTransform({ ...geometry, rotate: 270 }, 1, 180).rotation).toBe(90);
    expect(normalizeRotation(-90)).toBe(270);
    expect(normalizeRotation(450)).toBe(90);
    expect(normalizeRotation(Number.NaN)).toBe(0);
  });

  it('maps a viewport rectangle to a quad in user space that stays put when the zoom or the rotation changes', () => {
    // A glyph box drawn at scale 1, rotation 0.
    const t0 = pageTransform(geometry, 1, 0);
    const quad = rectToQuad(t0, { left: 100, top: 50, right: 160, bottom: 62 });
    expect(quad).toEqual([100, 350, 160, 350, 100, 338, 160, 338]);
    // The same quad drawn at another zoom and a quarter turn lands where the glyph is drawn there.
    for (const [scale, rotation] of [[2, 0], [0.75, 90], [1.5, 180], [1, 270]] as const) {
      const t = pageTransform(geometry, scale, rotation);
      const rect = quadViewportRect(t, quad);
      const again = rectToQuad(t, { left: rect.left, top: rect.top, right: rect.left + rect.width, bottom: rect.top + rect.height });
      // The same four corners as a set (a rotated page lists them in its own order).
      const corners = (q: number[]): string[] => [0, 2, 4, 6].map((i) => `${q[i].toFixed(6)},${q[i + 1].toFixed(6)}`).sort();
      expect(corners(again)).toEqual(corners(quad));
    }
  });
});
