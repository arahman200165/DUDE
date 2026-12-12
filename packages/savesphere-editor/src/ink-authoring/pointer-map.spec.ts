import { describe, expect, it } from 'vitest';
import { inkPointFromSample, type ContainerFrame } from './pointer-samples.js';

const sample = { clientX: 130, clientY: 250, pressure: 0.5, tiltX: 0, tiltY: 0, timeStamp: 1010, pointerType: 'pen' as const };

describe('inkPointFromSample with a host pointer mapping (a rotated PDF page)', () => {
  const base: ContainerFrame = { left: 100, top: 200, scaleX: 2, scaleY: 2 };

  it('keeps the scale-only mapping when the frame has no map', () => {
    expect(inkPointFromSample(sample, base, 1000)).toMatchObject({ x: 60, y: 100, t: 10 });
  });

  it('uses the map when it answers, and falls back to the scale when it does not', () => {
    const rotated: ContainerFrame = { ...base, map: (x, y) => [y - 200, 100 - (x - 100)] };
    expect(inkPointFromSample(sample, rotated, 1000)).toMatchObject({ x: 50, y: 70 });
    const none: ContainerFrame = { ...base, map: () => null };
    expect(inkPointFromSample(sample, none, 1000)).toMatchObject({ x: 60, y: 100 });
  });
});
