import { describe, expect, it } from 'vitest';
import { pageToViewport, pageTransform, type PageGeometry } from '../coordinates.js';
import { applyMatrix, clientToInk, cssMatrix, inkPageSize, inkToUser, inkToViewportMatrix, inkUnitsPerUserUnit, invertMatrix, userToInk, viewportDeltaToUser } from './page-space.js';

const GEOMETRIES: PageGeometry[] = [
  { view: [0, 0, 612, 792], rotate: 0 },
  { view: [10, 20, 400, 600], rotate: 90 },
  { view: [0, 0, 595, 842], rotate: 180, userUnit: 2 },
  { view: [-30, 5, 300, 500], rotate: 270 },
];

describe('ink space', () => {
  it('is 96 dpi, top-left, y down, on the un-rotated crop box', () => {
    const g = GEOMETRIES[0]!;
    expect(inkUnitsPerUserUnit(g)).toBeCloseTo(96 / 72);
    expect(inkPageSize(g)).toEqual({ width: 612 * (96 / 72), height: 792 * (96 / 72) });
    expect(inkToUser(g, [0, 0])).toEqual([0, 792]);
    expect(userToInk(g, [0, 792])).toEqual([0, 0]);
    const g2 = GEOMETRIES[2]!;
    expect(inkUnitsPerUserUnit(g2)).toBeCloseTo((96 / 72) * 2);
  });

  it('round-trips with user space', () => {
    for (const g of GEOMETRIES) {
      const back = inkToUser(g, userToInk(g, [123.5, 200.25]));
      expect(back[0]).toBeCloseTo(123.5, 9);
      expect(back[1]).toBeCloseTo(200.25, 9);
    }
  });
});

describe('the ink container matrix', () => {
  it('lands every ink point where the user-space route puts it, at every rotation, view rotation and zoom', () => {
    for (const g of GEOMETRIES) {
      for (const viewRotation of [0, 90, 180, 270]) {
        for (const scale of [1, 1.6, 3.2]) {
          const transform = pageTransform(g, scale, viewRotation);
          const matrix = inkToViewportMatrix(g, transform);
          for (const ink of [[0, 0], [100, 50], [333.3, 721.9]] as const) {
            const viaUser = pageToViewport(transform, inkToUser(g, ink));
            const direct = applyMatrix(matrix, ink);
            expect(direct[0]).toBeCloseTo(viaUser[0], 6);
            expect(direct[1]).toBeCloseTo(viaUser[1], 6);
          }
        }
      }
    }
  });

  it('puts the ink container on the rendered page: its corners are the page corners', () => {
    const g = GEOMETRIES[1]!;
    const transform = pageTransform(g, 1.5, 90);
    const matrix = inkToViewportMatrix(g, transform);
    const size = inkPageSize(g);
    const xs = [0, size.width].flatMap((x) => [0, size.height].map((y) => applyMatrix(matrix, [x, y])));
    expect(Math.min(...xs.map((p) => p[0]))).toBeCloseTo(0, 6);
    expect(Math.min(...xs.map((p) => p[1]))).toBeCloseTo(0, 6);
    expect(Math.max(...xs.map((p) => p[0]))).toBeCloseTo(transform.width, 6);
    expect(Math.max(...xs.map((p) => p[1]))).toBeCloseTo(transform.height, 6);
  });

  it('maps a pointer back to ink space through the page element origin', () => {
    const g = GEOMETRIES[0]!;
    const transform = pageTransform(g, 2, 270);
    const matrix = inkToViewportMatrix(g, transform);
    const ink: [number, number] = [210, 380];
    const [vx, vy] = applyMatrix(matrix, ink);
    const back = clientToInk(matrix, { left: 40, top: 100 }, vx + 40, vy + 100)!;
    expect(back[0]).toBeCloseTo(ink[0], 6);
    expect(back[1]).toBeCloseTo(ink[1], 6);
    expect(clientToInk([0, 0, 0, 0, 0, 0], { left: 0, top: 0 }, 1, 1)).toBeNull();
  });

  it('inverts matrices and writes a CSS matrix', () => {
    const m = [2, 0, 0, 3, 5, 7] as const;
    const inverse = invertMatrix(m)!;
    expect(applyMatrix(inverse, applyMatrix(m, [4, 5]))[0]).toBeCloseTo(4);
    expect(invertMatrix([1, 2, 2, 4, 0, 0])).toBeNull();
    expect(cssMatrix([1, 0, 0, -1, 0.5, 2])).toBe('matrix(1,0,0,-1,0.5,2)');
  });

  it('turns a screen drag into a user-space move that follows the page rotation', () => {
    const g = GEOMETRIES[0]!;
    const right = viewportDeltaToUser(pageTransform(g, 1, 0), [10, 0]);
    expect(right[0]).toBeGreaterThan(0);
    expect(right[1]).toBeCloseTo(0);
    const down = viewportDeltaToUser(pageTransform(g, 1, 0), [0, 10]);
    expect(down[1]).toBeLessThan(0);
    // At 90 degrees clockwise a drag to the right runs down the user-space y axis.
    const rotated = viewportDeltaToUser(pageTransform(g, 1, 90), [10, 0]);
    expect(rotated[0]).toBeCloseTo(0);
    expect(rotated[1]).toBeGreaterThan(0);
  });
});
