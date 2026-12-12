import { describe, expect, it } from 'vitest';
import { clipRect, pickInkPage, pointerToInk, randomAnnotationId, strokeToInk, zoomThrough, type NativeStrokeMessage } from './pdf-host-model.js';

const view = { left: 0, top: 0, width: 400, height: 600 };
const identity = (x: number, y: number): [number, number] => [x, y];

describe('clipRect', () => {
  it('returns the visible part of a page', () => {
    expect(clipRect({ left: 10, top: -100, width: 300, height: 400 }, view)).toEqual({ x: 10, y: 0, width: 300, height: 300 });
    expect(clipRect({ left: -50, top: 500, width: 300, height: 400 }, view)).toEqual({ x: 0, y: 500, width: 250, height: 100 });
  });
  it('returns null when nothing (less than a pixel) is visible', () => {
    expect(clipRect({ left: 0, top: 600, width: 300, height: 400 }, view)).toBeNull();
    expect(clipRect({ left: 0, top: 599.5, width: 300, height: 400 }, view)).toBeNull();
    expect(clipRect({ left: 500, top: 0, width: 300, height: 400 }, view)).toBeNull();
    expect(clipRect({ left: 0, top: 0, width: 0, height: 0 }, view)).toBeNull();
    expect(clipRect({ left: Number.NaN, top: 0, width: 10, height: 10 }, view)).toBeNull();
  });
});

describe('pickInkPage', () => {
  const pages = [
    { pageIndex: 3, rect: { left: 0, top: -500, width: 400, height: 600 } },
    { pageIndex: 4, rect: { left: 0, top: 108, width: 400, height: 600 } },
  ];
  it('takes the page with the most visible area', () => {
    expect(pickInkPage(pages, view, null)).toEqual({ pageIndex: 4, rect: { x: 0, y: 108, width: 400, height: 492 } });
  });
  it('prefers the hovered page while it is visible, and falls back when it is not', () => {
    expect(pickInkPage(pages, view, 3)?.pageIndex).toBe(3);
    expect(pickInkPage(pages, view, 9)?.pageIndex).toBe(4);
  });
  it('breaks a tie toward the lower page and answers null with nothing visible', () => {
    const tie = [{ pageIndex: 2, rect: { left: 0, top: 0, width: 100, height: 100 } }, { pageIndex: 1, rect: { left: 200, top: 0, width: 100, height: 100 } }];
    expect(pickInkPage(tie, view, null)?.pageIndex).toBe(1);
    expect(pickInkPage([], view, null)).toBeNull();
    expect(pickInkPage([{ pageIndex: 0, rect: { left: 0, top: 900, width: 10, height: 10 } }], view, 0)).toBeNull();
  });
});

describe('zoomThrough', () => {
  it('measures CSS pixels per ink unit through the page matrix, for any rotation', () => {
    // ink = client / 2 (zoom 2)
    expect(zoomThrough((x, y) => [x / 2, y / 2])).toBeCloseTo(2);
    // rotated 90 degrees and zoom 1.5: ink x = client y / 1.5, ink y = -client x / 1.5
    expect(zoomThrough((x, y) => [y / 1.5, -x / 1.5])).toBeCloseTo(1.5);
  });
  it('is null for a degenerate matrix', () => {
    expect(zoomThrough(() => null)).toBeNull();
    expect(zoomThrough(() => [0, 0])).toBeNull();
    expect(zoomThrough((x) => [x, 0])).toBeNull();
  });
});

const stroke = (over: Partial<NativeStrokeMessage> = {}): NativeStrokeMessage => ({
  type: 'ink-stroke-columns', pageIndex: 2, strokeId: 's', tool: 'pen', brush: 'pressure-pen', size: 4, startTime: 0, count: 2,
  x: [10, 20], y: [30, 40], t: [0, 8], pressure: [0.5, 0.6], tilt: [0, 2], orientation: [0, 7], ...over,
});

describe('strokeToInk', () => {
  it('maps points relative to the reported rect through the page matrix and divides the width by the zoom', () => {
    // client = origin + local; ink = client / 2
    const result = strokeToInk(stroke(), { x: 100, y: 200 }, (x, y) => [x / 2, y / 2], 2)!;
    expect(result.points.map(p => [p.x, p.y])).toEqual([[55, 115], [60, 120]]);
    expect(result.size).toBe(2);
    expect(result.points[0]).toMatchObject({ t: 0, pressure: 0.5 });
  });
  it('clamps tilt and orientation to the codec bounds and keeps the width within the ink limits', () => {
    const result = strokeToInk(stroke({ size: 1000 }), { x: 0, y: 0 }, identity, 1)!;
    expect(result.points[1]!.tilt).toBeCloseTo(Math.PI / 2);
    expect(result.points[1]!.orientation).toBeCloseTo(2 * Math.PI);
    expect(result.size).toBe(256);
    expect(strokeToInk(stroke({ size: 0.001 }), { x: 0, y: 0 }, identity, 1)!.size).toBe(0.1);
  });
  it('refuses a point that does not map and a bad zoom', () => {
    expect(strokeToInk(stroke(), { x: 0, y: 0 }, () => null, 1)).toBeNull();
    expect(strokeToInk(stroke(), { x: 0, y: 0 }, () => [Number.NaN, 0], 1)).toBeNull();
    expect(strokeToInk(stroke(), { x: 0, y: 0 }, identity, 0)).toBeNull();
    expect(strokeToInk(stroke(), { x: 0, y: 0 }, identity, Number.NaN)).toBeNull();
  });
});

describe('pointerToInk and randomAnnotationId', () => {
  it('maps eraser samples and drops the ones that do not map', () => {
    expect(pointerToInk({ x: 10, y: 10 }, [1, 2, 3], [4, 5, 6], (x, y) => (x === 12 ? null : [x, y]))).toEqual([[11, 14], [13, 16]]);
  });
  it('makes IDs of the layer alphabet and length', () => {
    const id = randomAnnotationId(count => Uint8Array.from({ length: count }, (_, i) => i * 17));
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(id.length).toBeLessThanOrEqual(40);
  });
});
