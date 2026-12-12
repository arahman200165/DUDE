import { describe, expect, it } from 'vitest';
import { pageToViewport, pageTransform, viewportToPage, type PageGeometry } from '../coordinates.js';
import type { TextBoxRect } from '../../types.js';
import {
  CLICK_DRAG_THRESHOLD_PX, DEFAULT_TEXT_BOX_SIZE, MIN_TEXT_BOX_SIZE, boxViewport, fontPixels, hitTestBox, keepOnPage, moveRect, rectFromDrag, resizeRect, viewportToBoxLocal,
} from './text-box-geometry.js';

const PAGE: PageGeometry = { view: [0, 0, 612, 792], rotate: 0 };
const RECT: TextBoxRect = { x: 100, y: 500, width: 200, height: 40 };
const ROTATIONS = [0, 90, 180, 270] as const;
const SCALES = [1, 1.5, 3];

describe('boxViewport', () => {
  it('is the box as the reader sees it, rotated with the page', () => {
    for (const rotation of ROTATIONS) {
      for (const scale of SCALES) {
        const t = pageTransform(PAGE, scale, rotation);
        const v = boxViewport(t, RECT);
        expect(v.rotation).toBe(rotation);
        expect(v.width).toBeCloseTo(200 * t.scale);
        expect(v.height).toBeCloseTo(40 * t.scale);
        const w = rotation % 180 === 0 ? v.width : v.height;
        expect(v.bounds.right - v.bounds.left).toBeCloseTo(w);
        // The page corner (x, y) lands on a corner of the bounds.
        const corner = pageToViewport(t, [RECT.x, RECT.y]);
        expect([v.bounds.left, v.bounds.right].some((x) => Math.abs(x - corner[0]) < 1e-6)).toBe(true);
        expect([v.bounds.top, v.bounds.bottom].some((y) => Math.abs(y - corner[1]) < 1e-6)).toBe(true);
      }
    }
  });

  it('maps a viewport point into the box frame so the corner (x, y) is its top-left at every rotation', () => {
    for (const rotation of ROTATIONS) {
      const t = pageTransform(PAGE, 1.25, rotation);
      const v = boxViewport(t, RECT);
      const topLeft = viewportToBoxLocal(v, pageToViewport(t, [RECT.x, RECT.y]));
      expect(topLeft[0]).toBeCloseTo(0, 6);
      expect(topLeft[1]).toBeCloseTo(0, 6);
      const bottomRight = viewportToBoxLocal(v, pageToViewport(t, [RECT.x + RECT.width, RECT.y - RECT.height]));
      expect(bottomRight[0]).toBeCloseTo(v.width, 6);
      expect(bottomRight[1]).toBeCloseTo(v.height, 6);
    }
  });
});

describe('hitTestBox', () => {
  it('finds the corner handles, the edge strip and the inside, at any rotation and zoom', () => {
    for (const rotation of ROTATIONS) {
      for (const scale of SCALES) {
        const t = pageTransform(PAGE, scale, rotation);
        const at = (x: number, y: number): [number, number] => pageToViewport(t, [x, y]);
        const inset = 14 / t.scale;
        expect(hitTestBox(t, RECT, at(RECT.x, RECT.y))).toBe('nw');
        expect(hitTestBox(t, RECT, at(RECT.x + RECT.width, RECT.y))).toBe('ne');
        expect(hitTestBox(t, RECT, at(RECT.x + RECT.width, RECT.y - RECT.height))).toBe('se');
        expect(hitTestBox(t, RECT, at(RECT.x, RECT.y - RECT.height))).toBe('sw');
        expect(hitTestBox(t, RECT, at(RECT.x + RECT.width / 2, RECT.y - RECT.height / 2))).toBe('inside');
        expect(hitTestBox(t, RECT, at(RECT.x + RECT.width / 2, RECT.y))).toBe('edge');
        expect(hitTestBox(t, RECT, at(RECT.x + inset + 40, RECT.y + 30 / t.scale + 20))).toBeNull();
        expect(hitTestBox(t, RECT, at(RECT.x - 80, RECT.y - 20))).toBeNull();
      }
    }
  });
});

describe('moveRect', () => {
  it('moves by what the reader dragged, whatever the zoom and rotation', () => {
    for (const rotation of ROTATIONS) {
      for (const scale of SCALES) {
        const t = pageTransform(PAGE, scale, rotation);
        const before = boxViewport(t, RECT);
        const moved = moveRect(RECT, [30, -12], t);
        const after = boxViewport(t, moved);
        expect(after.centre[0] - before.centre[0]).toBeCloseTo(30, 6);
        expect(after.centre[1] - before.centre[1]).toBeCloseTo(-12, 6);
        expect(moved.width).toBe(RECT.width);
        expect(moved.height).toBe(RECT.height);
      }
    }
  });
});

describe('resizeRect', () => {
  it('keeps the opposite corner where it is and follows the dragged one, under rotation and zoom', () => {
    const handles = { nw: [RECT.x + RECT.width, RECT.y - RECT.height], ne: [RECT.x, RECT.y - RECT.height], se: [RECT.x, RECT.y], sw: [RECT.x + RECT.width, RECT.y] } as const;
    const dragged = { nw: [RECT.x, RECT.y], ne: [RECT.x + RECT.width, RECT.y], se: [RECT.x + RECT.width, RECT.y - RECT.height], sw: [RECT.x, RECT.y - RECT.height] } as const;
    for (const rotation of ROTATIONS) {
      for (const scale of [1, 2]) {
        const t = pageTransform(PAGE, scale, rotation);
        for (const handle of ['nw', 'ne', 'se', 'sw'] as const) {
          const start = pageToViewport(t, dragged[handle]);
          const target: [number, number] = [start[0] + 8, start[1] + 6];
          const next = resizeRect(RECT, handle, [8, 6], t, 1);
          const fixed = handles[handle];
          const corners = [[next.x, next.y], [next.x + next.width, next.y], [next.x + next.width, next.y - next.height], [next.x, next.y - next.height]] as const;
          // The fixed corner is still a corner.
          expect(corners.some((c) => Math.abs(c[0] - fixed[0]) < 1e-6 && Math.abs(c[1] - fixed[1]) < 1e-6)).toBe(true);
          // The dragged corner followed the pointer (it is the corner diagonal to the fixed one).
          const index = corners.findIndex((c) => Math.abs(c[0] - fixed[0]) < 1e-6 && Math.abs(c[1] - fixed[1]) < 1e-6);
          const diagonal = corners[(index + 2) % 4]!;
          const onScreen = pageToViewport(t, diagonal);
          expect(onScreen[0]).toBeCloseTo(target[0], 5);
          expect(onScreen[1]).toBeCloseTo(target[1], 5);
        }
      }
    }
  });

  it('never makes a box smaller than the minimum, holding the opposite edge', () => {
    const t = pageTransform(PAGE, 1, 0);
    const squeezed = resizeRect(RECT, 'se', [-5000, -5000], t);
    expect(squeezed.width).toBe(MIN_TEXT_BOX_SIZE);
    expect(squeezed.height).toBe(MIN_TEXT_BOX_SIZE);
    expect([squeezed.x, squeezed.y]).toEqual([RECT.x, RECT.y]);
    const fromWest = resizeRect(RECT, 'nw', [5000, 5000], t);
    expect(fromWest.x + fromWest.width).toBeCloseTo(RECT.x + RECT.width);
    expect(fromWest.y - fromWest.height).toBeCloseTo(RECT.y - RECT.height);
    expect(fromWest.width).toBe(MIN_TEXT_BOX_SIZE);
  });
});

describe('rectFromDrag', () => {
  it('makes the user-space rectangle of a drag, whichever way it ran and at any rotation', () => {
    for (const rotation of ROTATIONS) {
      const t = pageTransform(PAGE, 1.5, rotation);
      const a = pageToViewport(t, [100, 400]);
      const b = pageToViewport(t, [260, 360]);
      for (const [p, q] of [[a, b], [b, a]] as const) {
        const r = rectFromDrag(p, q, t);
        expect(r.x).toBeCloseTo(100, 6);
        expect(r.y).toBeCloseTo(400, 6);
        expect(r.width).toBeCloseTo(160, 6);
        expect(r.height).toBeCloseTo(40, 6);
      }
    }
  });

  it('turns a click into a default box centred on it, and a tiny drag into the minimum', () => {
    const t = pageTransform(PAGE, 1, 90);
    const click: [number, number] = [200, 300];
    const box = rectFromDrag(click, [click[0] + CLICK_DRAG_THRESHOLD_PX - 1, click[1]], t);
    expect([box.width, box.height]).toEqual([DEFAULT_TEXT_BOX_SIZE.width, DEFAULT_TEXT_BOX_SIZE.height]);
    const centre = viewportToPage(t, click);
    expect(box.x + box.width / 2).toBeCloseTo(centre[0], 6);
    expect(box.y - box.height / 2).toBeCloseTo(centre[1], 6);
    const thin = rectFromDrag([10, 10], [200, 12], pageTransform(PAGE, 1, 0));
    expect(thin.height).toBe(MIN_TEXT_BOX_SIZE);
  });
});

describe('keepOnPage and fontPixels', () => {
  it('pulls a box back so its centre is on the page', () => {
    const moved = keepOnPage({ x: 5000, y: -3000, width: 100, height: 20 }, PAGE.view);
    expect(moved.x + 50).toBeCloseTo(612);
    expect(moved.y - 10).toBeCloseTo(0);
    expect(keepOnPage(RECT, PAGE.view)).toEqual(RECT);
  });

  it('scales the font with the zoom', () => {
    expect(fontPixels(12, pageTransform(PAGE, 1, 0))).toBeCloseTo(12);
    expect(fontPixels(12, pageTransform(PAGE, 2, 90))).toBeCloseTo(24);
  });
});
