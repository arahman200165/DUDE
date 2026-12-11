/** The `d` field of a store entry: an immutable header and the codec blob (PD-219). */
import { CODEC_VERSION, DEFAULT_CODEC_OPTIONS, decodePoints, encodePoints, type CodecOptions } from './codec.js';
import { BRUSH_FAMILIES, TOOLS } from './brushes.js';
import type { BrushFamily, InkPoint, Stroke, Tool } from './types.js';

export type StrokeDataInput = Pick<Stroke, 'tool' | 'brush' | 'size' | 'startTime' | 'points'>;

export interface StrokeData {
  tool: Tool;
  brush: BrushFamily;
  size: number;
  startTime: number;
  points: InkPoint[];
}

const HEADER_FIXED = 6;

function varintBytes(v: number): number[] {
  const out: number[] = [];
  while (v >= 0x80) {
    out.push((v % 128) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return out;
}

/** d = [tool u8][brush u8][size f32 le][startTime varint][codec blob] */
export function packStrokeData(s: StrokeDataInput, opt: Readonly<CodecOptions> = DEFAULT_CODEC_OPTIONS): Uint8Array {
  const tool = TOOLS.indexOf(s.tool);
  const brush = BRUSH_FAMILIES.indexOf(s.brush);
  if (tool < 0 || brush < 0) throw new Error('ink store: unknown tool or brush');
  if (!Number.isFinite(s.size) || s.size <= 0) throw new Error('ink store: stroke size must be positive');
  if (!Number.isFinite(s.startTime) || s.startTime < 0) throw new Error('ink store: stroke start time must be a non-negative number');
  const blob = encodePoints(s.points, opt);
  const st = varintBytes(Math.round(s.startTime));
  const out = new Uint8Array(HEADER_FIXED + st.length + blob.length);
  out[0] = tool;
  out[1] = brush;
  new DataView(out.buffer).setFloat32(2, s.size, true);
  out.set(st, HEADER_FIXED);
  out.set(blob, HEADER_FIXED + st.length);
  return out;
}

export function unpackStrokeData(d: Uint8Array): StrokeData {
  if (d.length < HEADER_FIXED + 1) throw new Error('ink store: stroke data too short');
  const tool = TOOLS[d[0]!];
  const brush = BRUSH_FAMILIES[d[1]!];
  if (!tool || !brush) throw new Error('ink store: unknown tool or brush');
  const size = new DataView(d.buffer, d.byteOffset, d.byteLength).getFloat32(2, true);
  // Written data always has a positive finite size (`packStrokeData` refuses anything else); a NaN, infinite or non-positive one is a damaged or hostile entry, and would put NaN geometry into the renderer.
  if (!Number.isFinite(size) || size <= 0) throw new Error('ink store: invalid stroke size');
  let pos = HEADER_FIXED;
  let startTime = 0;
  let mul = 1;
  for (;;) {
    if (pos >= d.length) throw new Error('ink store: truncated header');
    const b = d[pos++]!;
    startTime += (b & 0x7f) * mul;
    if (b < 0x80) break;
    mul *= 128;
  }
  if (d[pos] !== CODEC_VERSION) throw new Error('ink store: unsupported codec version');
  return { tool, brush, size: Math.round(size * 1000) / 1000, startTime, points: decodePoints(d.subarray(pos)) };
}
