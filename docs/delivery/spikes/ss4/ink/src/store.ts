/**
 * Yjs ink store (PD-219 candidate). One Y.Map per container, keyed by stroke ID. Each entry is a nested Y.Map:
 *   d  Uint8Array  immutable: header (tool, brush, size, startTime) + the codec blob of the points (written once)
 *   c  string      colour (optional; absent = 'auto' i.e. the theme foreground)
 *   x  number[]    transform (optional; absent = identity). [a,b,c,d,e,f], or [e,f] for a pure translation
 * Erase = delete the key. Everything else is a field write on the entry, so it is a no-op once the entry is gone.
 */
import * as Y from 'yjs';
import { CODEC_VERSION, DEFAULT_OPTIONS, decodePoints, encodePoints, type CodecOptions } from './codec.ts';
import type { BrushFamily, InkPoint, Stroke, Tool } from './types.ts';

export type Matrix = [number, number, number, number, number, number];
export const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

const TOOLS: Tool[] = ['pen', 'highlighter'];
const BRUSHES: BrushFamily[] = ['pressure-pen', 'marker', 'highlighter'];

function varintBytes(v: number): number[] {
  const out: number[] = [];
  while (v >= 0x80) {
    out.push((v % 128) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return out;
}

/** d = [tool u8][brush u8][size f32][startTime varint][codec blob] */
export function packStrokeData(s: Pick<Stroke, 'tool' | 'brush' | 'size' | 'startTime' | 'points'>, opt: CodecOptions = DEFAULT_OPTIONS): Uint8Array {
  const blob = encodePoints(s.points, opt);
  const st = varintBytes(s.startTime);
  const out = new Uint8Array(2 + 4 + st.length + blob.length);
  out[0] = TOOLS.indexOf(s.tool);
  out[1] = BRUSHES.indexOf(s.brush);
  new DataView(out.buffer).setFloat32(2, s.size, true);
  out.set(st, 6);
  out.set(blob, 6 + st.length);
  return out;
}

export function unpackStrokeData(d: Uint8Array): { tool: Tool; brush: BrushFamily; size: number; startTime: number; points: InkPoint[] } {
  const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const size = dv.getFloat32(2, true);
  let pos = 6;
  let startTime = 0;
  let mul = 1;
  for (;;) {
    const b = d[pos++]!;
    startTime += (b & 0x7f) * mul;
    if (b < 0x80) break;
    mul *= 128;
  }
  if (d[pos] !== CODEC_VERSION) throw new Error('ink store: unsupported codec version');
  return { tool: TOOLS[d[0]!]!, brush: BRUSHES[d[1]!]!, size: Math.round(size * 1000) / 1000, startTime, points: decodePoints(d.subarray(pos)) };
}

export function multiply(m: Matrix, n: Matrix): Matrix {
  // result = n * m  (apply m first, then n)
  return [
    n[0] * m[0] + n[2] * m[1],
    n[1] * m[0] + n[3] * m[1],
    n[0] * m[2] + n[2] * m[3],
    n[1] * m[2] + n[3] * m[3],
    n[0] * m[4] + n[2] * m[5] + n[4],
    n[1] * m[4] + n[3] * m[5] + n[5],
  ];
}

export interface DecodedStroke extends Stroke {
  transform?: Matrix;
}

export class InkStore {
  readonly doc: Y.Doc;
  readonly map: Y.Map<Y.Map<unknown>>;
  private readonly opt: CodecOptions;
  constructor(doc: Y.Doc, container = 'ink', opt: CodecOptions = DEFAULT_OPTIONS) {
    this.doc = doc;
    this.map = doc.getMap<Y.Map<unknown>>(container);
    this.opt = opt;
  }

  get size(): number {
    return this.map.size;
  }
  has(id: string): boolean {
    return this.map.has(id);
  }
  ids(): string[] {
    return Array.from(this.map.keys());
  }

  private entry(s: Pick<Stroke, 'tool' | 'brush' | 'size' | 'startTime' | 'points' | 'color'> & { transform?: Matrix }): Y.Map<unknown> {
    const e = new Y.Map<unknown>();
    e.set('d', packStrokeData(s, this.opt));
    if (s.color && s.color !== 'auto') e.set('c', s.color);
    if (s.transform) e.set('x', s.transform);
    return e;
  }

  /** Add a finished stroke (one transaction = one small update). */
  add(s: Stroke & { transform?: Matrix }): void {
    this.doc.transact(() => {
      this.map.set(s.id, this.entry(s));
    });
  }

  /** Add many strokes in a single transaction (paste, partial-erase pieces, import). */
  addMany(list: (Stroke & { transform?: Matrix })[]): void {
    this.doc.transact(() => {
      for (const s of list) this.map.set(s.id, this.entry(s));
    });
  }

  /** Whole-stroke erase: deletes the key. */
  erase(ids: string[]): void {
    this.doc.transact(() => {
      for (const id of ids) this.map.delete(id);
    });
  }

  /** Partial erase: delete the original and add the surviving pieces under new IDs, in one transaction. */
  partialErase(id: string, pieces: (Stroke & { transform?: Matrix })[]): void {
    this.doc.transact(() => {
      this.map.delete(id);
      for (const p of pieces) this.map.set(p.id, this.entry(p));
    });
  }

  /** Lasso move/resize/rotate: writes only the transform field (composed with the current one). A no-op for erased strokes. */
  transform(ids: string[], m: Matrix, translateOnly = false): void {
    this.doc.transact(() => {
      for (const id of ids) {
        const e = this.map.get(id);
        if (!e) continue;
        const cur = (e.get('x') as number[] | undefined) ?? undefined;
        const curM: Matrix = !cur ? IDENTITY : cur.length === 2 ? [1, 0, 0, 1, cur[0]!, cur[1]!] : (cur as Matrix);
        const next = multiply(curM, m);
        e.set('x', translateOnly && next[0] === 1 && next[1] === 0 && next[2] === 0 && next[3] === 1 ? [next[4], next[5]] : next);
      }
    });
  }

  recolour(ids: string[], color: string): void {
    this.doc.transact(() => {
      for (const id of ids) {
        const e = this.map.get(id);
        if (e) e.set('c', color);
      }
    });
  }

  get(id: string): DecodedStroke | undefined {
    const e = this.map.get(id);
    if (!e) return undefined;
    const d = e.get('d') as Uint8Array | undefined;
    if (!d) return undefined;
    const u = unpackStrokeData(d);
    const x = e.get('x') as number[] | undefined;
    const out: DecodedStroke = { id, tool: u.tool, brush: u.brush, size: u.size, startTime: u.startTime, color: (e.get('c') as string | undefined) ?? 'auto', points: u.points };
    if (x) out.transform = x.length === 2 ? [1, 0, 0, 1, x[0]!, x[1]!] : (x as Matrix);
    return out;
  }

  /** All strokes in startTime order (ties by id), for rendering. */
  strokes(): DecodedStroke[] {
    const out: DecodedStroke[] = [];
    for (const id of this.map.keys()) {
      const s = this.get(id);
      if (s) out.push(s);
    }
    out.sort((a, b) => a.startTime - b.startTime || (a.id < b.id ? -1 : 1));
    return out;
  }

  /** Canonical, order-independent snapshot (for equality in tests): id -> {d hex hash input, c, x}. */
  snapshot(): Record<string, { d: string; c: string | null; x: number[] | null }> {
    const out: Record<string, { d: string; c: string | null; x: number[] | null }> = {};
    for (const id of Array.from(this.map.keys()).sort()) {
      const e = this.map.get(id)!;
      const d = e.get('d') as Uint8Array | undefined;
      out[id] = { d: d ? Buffer.from(d).toString('base64') : '', c: (e.get('c') as string | undefined) ?? null, x: (e.get('x') as number[] | undefined) ?? null };
    }
    return out;
  }
}
