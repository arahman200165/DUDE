/** Ink limits (PD-219): size accounting, the limit error, stroke splitting and transaction chunking. */
import type * as Y from 'yjs';
import { INK_LIMITS } from './constants.js';
import type { InkPoint, Stroke } from './types.js';

export type InkLimitReason = 'strokes' | 'bytes' | 'points';

export class InkLimitError extends Error {
  constructor(
    readonly reason: InkLimitReason,
    message: string,
  ) {
    super(message);
    this.name = 'InkLimitError';
  }
}

export interface InkUsage {
  strokes: number;
  /** The sum over strokes of the stored data bytes plus `INK_LIMITS.strokeByteOverhead`. */
  bytes: number;
}

/** What one stroke counts against the per-note byte limit. */
export const strokeCost = (dataBytes: number): number => dataBytes + INK_LIMITS.strokeByteOverhead;

/** Count the strokes and bytes of one ink container map. */
export function measureInkMap(map: Y.Map<Y.Map<unknown>>): InkUsage {
  let strokes = 0;
  let bytes = 0;
  map.forEach((entry) => {
    const d = entry.get('d');
    if (!(d instanceof Uint8Array)) return;
    strokes++;
    bytes += strokeCost(d.length);
  });
  return { strokes, bytes };
}

/** Count the ink of a note: the named containers of one document. */
export function measureInkDoc(doc: Y.Doc, containers: Iterable<string>): InkUsage {
  const total: InkUsage = { strokes: 0, bytes: 0 };
  for (const name of containers) {
    const u = measureInkMap(doc.getMap<Y.Map<unknown>>(name));
    total.strokes += u.strokes;
    total.bytes += u.bytes;
  }
  return total;
}

/** A container against the limits. Merged state can exceed a limit (concurrent adds), so it is flagged, not rejected. */
export interface InkStatus extends InkUsage {
  /** Ink bytes of the note's other containers (0 when the store was given no way to know). */
  otherBytes: number;
  strokesRemaining: number;
  bytesRemaining: number;
  /** No further stroke fits: the editor offers "Continue in a new ink block". */
  full: boolean;
  /** A limit is exceeded already, which only a merge can cause. */
  overLimit: boolean;
}

export function inkStatus(usage: InkUsage, otherBytes = 0): InkStatus {
  const strokesRemaining = INK_LIMITS.maxStrokesPerContainer - usage.strokes;
  const bytesRemaining = INK_LIMITS.maxInkBytesPerNote - (usage.bytes + otherBytes);
  return {
    ...usage,
    otherBytes,
    strokesRemaining,
    bytesRemaining,
    full: strokesRemaining <= 0 || bytesRemaining <= strokeCost(0),
    overLimit: strokesRemaining < 0 || bytesRemaining < 0,
  };
}

/** A piece of a stroke: time re-based to start at 0 and the start time moved forward by the same offset. */
export function pieceOf(stroke: Stroke, points: InkPoint[], id: string): Stroke {
  const t0 = points[0]?.t ?? 0;
  return { ...stroke, id, startTime: stroke.startTime + t0, points: t0 === 0 ? points : points.map((p) => ({ ...p, t: p.t - t0 })) };
}

/**
 * Split a stroke longer than `maxPoints` into pieces that join end to end (each piece repeats the previous piece's last
 * point). The first piece keeps the stroke's ID; `newId(index)` names the others.
 */
export function splitStroke(stroke: Stroke, newId: (index: number) => string, maxPoints: number = INK_LIMITS.maxPointsPerStroke): Stroke[] {
  if (maxPoints < 2) throw new Error('ink: a stroke piece needs at least 2 points');
  const pts = stroke.points;
  if (pts.length <= maxPoints) return [stroke];
  const out: Stroke[] = [];
  const step = maxPoints - 1;
  for (let start = 0, index = 0; start < pts.length - 1; start += step, index++) {
    out.push(pieceOf(stroke, pts.slice(start, start + maxPoints), index === 0 ? stroke.id : newId(index)));
  }
  return out;
}

/** Group items into transactions: at most `maxItems` items and, when `cost` is given, at most `maxBytes` of cost (a single item may exceed it). */
export function chunkItems<T>(items: readonly T[], maxItems: number, cost?: (item: T) => number, maxBytes: number = INK_LIMITS.transactionByteBudget): T[][] {
  const out: T[][] = [];
  let cur: T[] = [];
  let bytes = 0;
  for (const item of items) {
    const c = cost ? cost(item) : 0;
    if (cur.length > 0 && (cur.length >= maxItems || (cost !== undefined && bytes + c > maxBytes))) {
      out.push(cur);
      cur = [];
      bytes = 0;
    }
    cur.push(item);
    bytes += c;
  }
  if (cur.length > 0) out.push(cur);
  return out;
}
