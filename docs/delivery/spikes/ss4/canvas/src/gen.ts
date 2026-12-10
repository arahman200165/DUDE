import { packStrokeData } from '../../ink/src/store.ts';
import type { InkPoint } from '../../ink/src/types.ts';

/** A small synthetic pen stroke blob (for tests). */
export function generatePenStroke(seed: number, n = 30): Uint8Array {
  const points: InkPoint[] = [];
  for (let i = 0; i < n; i++) points.push({ x: seed * 10 + i * 2, y: seed * 7 + Math.sin(i / 4 + seed) * 6, t: i * 4, pressure: 0.5, tilt: 0.7, orientation: 3.9 });
  return packStrokeData({ tool: 'pen', brush: 'pressure-pen', size: 3, startTime: 0, points });
}
