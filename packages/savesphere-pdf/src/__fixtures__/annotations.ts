import type { Anchor, Quad } from '../types.js';
import type { PlacedStroke } from '@dude-devtools/savesphere-ink';

/** A quad over a one-line rectangle in user space. */
export const quadAt = (x: number, y: number, w = 100, h = 12): Quad => [x, y + h, x + w, y + h, x, y, x + w, y];

export function anchorOf(pageIndex = 0, exact = 'the quick brown fox', over: Partial<Anchor> = {}): Anchor {
  return { pageIndex, quads: [quadAt(72, 700)], quote: { exact, prefix: 'Once upon ', suffix: ' jumped over' }, ...over };
}

/** A counter-based id source so specs never touch a random generator. */
export function idSource(prefix = 'a'): () => string {
  let n = 0;
  return () => `${prefix}${(n += 1)}`;
}

/** A short synthetic pen stroke: `n` points on a line starting at (x, y). */
export function penStroke(id: string, x = 10, y = 10, n = 12): PlacedStroke {
  const points = Array.from({ length: n }, (_, i) => ({ x: x + i * 6, y: y + Math.sin(i / 2) * 8, t: i * 8, pressure: 0.5, tilt: 0.7, orientation: 3.9 }));
  return { id, tool: 'pen', brush: 'pressure-pen', size: 2.4, color: 'auto', startTime: 1000, points };
}
