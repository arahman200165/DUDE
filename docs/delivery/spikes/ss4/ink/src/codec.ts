/**
 * Stroke point codec (PD-219 candidate). One stroke's points -> one Uint8Array.
 *
 * Layout (version 1):
 *   byte 0   version (1)
 *   byte 1   options: bits 0-3 position fraction bits Q (positions are in 1/2^Q unit), bit 4 predictor (0 = delta, 1 = delta-of-delta),
 *            bit 5 columnar layout, bit 6 zero-run-length on the pressure/tilt/orientation delta columns
 *   varint   point count
 *   zigzag varint x0q, y0q (absolute, quantised), then bytes p0, tilt0, orient0 (8-bit absolute)
 *   points 1..n-1: position residuals (zigzag varint), time delta ms (varint), pressure/tilt/orientation deltas (zigzag varint)
 *
 * Quantisation: positions to 1/2^Q unit (absolute quantised value is stored and the residual taken between quantised values, so the
 * error never accumulates); pressure 0..1 -> 0..255; tilt 0..PI/2 -> 0..255; orientation 0..2PI -> 0..255 (wrapping delta).
 * Time offsets are integer milliseconds.
 */
import type { InkPoint } from './types.ts';

export interface CodecOptions {
  /** Position fraction bits: 4 = 1/16, 5 = 1/32, 6 = 1/64 unit. */
  q: number;
  /** Delta-of-delta (linear prediction) for positions. */
  dod: boolean;
  /** Columnar layout (all x residuals, then all y, ...) instead of interleaved. */
  columnar: boolean;
  /** Zero-run-length on the three slow channels. */
  rle: boolean;
  /** Golomb-Rice bit packing of every residual column (columnar; overrides `columnar` and `rle`). */
  rice?: boolean;
}

export const CODEC_VERSION = 1;
export const DEFAULT_OPTIONS: CodecOptions = { q: 5, dod: true, columnar: true, rle: true, rice: true };

class Writer {
  buf = new Uint8Array(256);
  len = 0;
  private grow(n: number): void {
    if (this.len + n <= this.buf.length) return;
    let cap = this.buf.length * 2;
    while (cap < this.len + n) cap *= 2;
    const b = new Uint8Array(cap);
    b.set(this.buf.subarray(0, this.len));
    this.buf = b;
  }
  byte(v: number): void {
    this.grow(1);
    this.buf[this.len++] = v & 0xff;
  }
  varint(v: number): void {
    // unsigned, up to 2^35 safely via arithmetic (positions fit well below)
    this.grow(6);
    while (v >= 0x80) {
      this.buf[this.len++] = (v % 128) | 0x80;
      v = Math.floor(v / 128);
    }
    this.buf[this.len++] = v;
  }
  zigzag(v: number): void {
    this.varint(v >= 0 ? v * 2 : -v * 2 - 1);
  }
  done(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

class Reader {
  pos = 0;
  readonly buf: Uint8Array;
  constructor(buf: Uint8Array) {
    this.buf = buf;
  }
  byte(): number {
    if (this.pos >= this.buf.length) throw new Error('ink codec: truncated');
    return this.buf[this.pos++]!;
  }
  varint(): number {
    let result = 0;
    let mul = 1;
    for (let i = 0; i < 7; i++) {
      const b = this.byte();
      result += (b & 0x7f) * mul;
      if (b < 0x80) return result;
      mul *= 128;
    }
    throw new Error('ink codec: varint too long');
  }
  zigzag(): number {
    const v = this.varint();
    return v % 2 === 0 ? v / 2 : -(v + 1) / 2;
  }
}

const q8 = (v: number, max: number): number => Math.min(255, Math.max(0, Math.round((v / max) * 255)));
const TWO_PI = Math.PI * 2;
const HALF_PI = Math.PI / 2;

export interface Quantised {
  x: number[];
  y: number[];
  t: number[];
  p: number[];
  tl: number[];
  o: number[];
}

export function quantise(points: InkPoint[], q: number): Quantised {
  const scale = 2 ** q;
  const out: Quantised = { x: [], y: [], t: [], p: [], tl: [], o: [] };
  for (const pt of points) {
    out.x.push(Math.round(pt.x * scale));
    out.y.push(Math.round(pt.y * scale));
    out.t.push(Math.round(pt.t));
    out.p.push(q8(pt.pressure, 1));
    out.tl.push(q8(pt.tilt, HALF_PI));
    out.o.push(q8(((pt.orientation % TWO_PI) + TWO_PI) % TWO_PI, TWO_PI));
  }
  return out;
}

/** Residual stream of positions under the chosen predictor. */
function residuals(v: number[], dod: boolean): number[] {
  const r: number[] = [];
  for (let i = 1; i < v.length; i++) {
    if (!dod || i < 2) r.push(v[i]! - v[i - 1]!);
    else r.push(v[i]! - (2 * v[i - 1]! - v[i - 2]!));
  }
  return r;
}

function writeSlow(w: Writer, deltas: number[], rle: boolean): void {
  if (!rle) {
    for (const d of deltas) w.zigzag(d);
    return;
  }
  // zero-run-length: a zero delta is followed by (run length - 1) of further zeros
  for (let i = 0; i < deltas.length; ) {
    const d = deltas[i]!;
    w.zigzag(d);
    i++;
    if (d === 0) {
      let run = 0;
      while (i < deltas.length && deltas[i] === 0) {
        run++;
        i++;
      }
      w.varint(run);
    }
  }
}

function readSlow(r: Reader, n: number, rle: boolean): number[] {
  const out: number[] = [];
  while (out.length < n) {
    const d = r.zigzag();
    out.push(d);
    if (rle && d === 0) {
      let run = r.varint();
      while (run-- > 0) out.push(0);
    }
  }
  if (out.length !== n) throw new Error('ink codec: run overflow');
  return out;
}


class BitWriter {
  bytes: number[] = [];
  cur = 0;
  n = 0;
  bit(b: number): void {
    this.cur = (this.cur << 1) | b;
    if (++this.n === 8) {
      this.bytes.push(this.cur);
      this.cur = 0;
      this.n = 0;
    }
  }
  bits(v: number, count: number): void {
    for (let i = count - 1; i >= 0; i--) this.bit(Math.floor(v / 2 ** i) % 2);
  }
  finish(): number[] {
    if (this.n > 0) this.bytes.push(this.cur << (8 - this.n));
    return this.bytes;
  }
}

class BitReader {
  pos = 0;
  readonly buf: Uint8Array;
  start: number;
  constructor(buf: Uint8Array, start: number) {
    this.buf = buf;
    this.start = start;
  }
  bit(): number {
    const byte = this.start + (this.pos >> 3);
    if (byte >= this.buf.length) throw new Error("ink codec: truncated bits");
    const b = (this.buf[byte]! >> (7 - (this.pos & 7))) & 1;
    this.pos++;
    return b;
  }
  bits(count: number): number {
    let v = 0;
    for (let i = 0; i < count; i++) v = v * 2 + this.bit();
    return v;
  }
}

const RICE_MAX_Q = 24;
const zz = (v: number): number => (v >= 0 ? v * 2 : -v * 2 - 1);
const unzz = (u: number): number => (u % 2 === 0 ? u / 2 : -(u + 1) / 2);

function riceCost(u: number[], k: number): number {
  let bits = 0;
  for (const v of u) {
    const q = Math.floor(v / 2 ** k);
    bits += q < RICE_MAX_Q ? q + 1 + k : RICE_MAX_Q + 32;
  }
  return bits;
}
function bestK(u: number[]): number {
  let best = 0;
  let bestCost = Infinity;
  for (let k = 0; k < 15; k++) {
    const c = riceCost(u, k);
    if (c < bestCost) {
      bestCost = c;
      best = k;
    }
  }
  return best;
}
function riceWrite(w: BitWriter, u: number, k: number): void {
  const q = Math.floor(u / 2 ** k);
  if (q < RICE_MAX_Q) {
    for (let i = 0; i < q; i++) w.bit(1);
    w.bit(0);
    w.bits(u % 2 ** k, k);
  } else {
    for (let i = 0; i < RICE_MAX_Q; i++) w.bit(1);
    w.bits(u, 32);
  }
}
function riceRead(r: BitReader, k: number): number {
  let q = 0;
  while (q < RICE_MAX_Q && r.bit() === 1) q++;
  if (q === RICE_MAX_Q) return r.bits(32);
  return q * 2 ** k + r.bits(k);
}

export function encodePoints(points: InkPoint[], opt: CodecOptions = DEFAULT_OPTIONS): Uint8Array {
  const n = points.length;
  const w = new Writer();
  w.byte(CODEC_VERSION);
  w.byte((opt.q & 0x0f) | (opt.dod ? 0x10 : 0) | (opt.columnar ? 0x20 : 0) | (opt.rle ? 0x40 : 0) | (opt.rice ? 0x80 : 0));
  w.varint(n);
  if (n === 0) return w.done();
  const qz = quantise(points, opt.q);
  w.zigzag(qz.x[0]!);
  w.zigzag(qz.y[0]!);
  w.byte(qz.p[0]!);
  w.byte(qz.tl[0]!);
  w.byte(qz.o[0]!);
  if (n === 1) return w.done();
  const rx = residuals(qz.x, opt.dod);
  const ry = residuals(qz.y, opt.dod);
  const dt: number[] = [];
  const dp: number[] = [];
  const dtl: number[] = [];
  const dor: number[] = [];
  for (let i = 1; i < n; i++) {
    dt.push(qz.t[i]! - qz.t[i - 1]!);
    dp.push(qz.p[i]! - qz.p[i - 1]!);
    dtl.push(qz.tl[i]! - qz.tl[i - 1]!);
    let d = qz.o[i]! - qz.o[i - 1]!;
    if (d > 127) d -= 256;
    else if (d < -128) d += 256;
    dor.push(d);
  }
  if (opt.rice) {
    const cols = [rx.map(zz), ry.map(zz), dt.map((v) => zz(v - 4)), dp.map(zz), dtl.map(zz), dor.map(zz)];
    const ks = cols.map(bestK);
    w.byte((ks[0]! << 4) | ks[1]!);
    w.byte((ks[2]! << 4) | ks[3]!);
    w.byte((ks[4]! << 4) | ks[5]!);
    const bw = new BitWriter();
    cols.forEach((c, ci) => c.forEach((u) => riceWrite(bw, u, ks[ci]!)));
    for (const b of bw.finish()) w.byte(b);
  } else if (opt.columnar) {
    for (const v of rx) w.zigzag(v);
    for (const v of ry) w.zigzag(v);
    for (const v of dt) w.varint(v);
    writeSlow(w, dp, opt.rle);
    writeSlow(w, dtl, opt.rle);
    writeSlow(w, dor, opt.rle);
  } else {
    for (let i = 0; i < n - 1; i++) {
      w.zigzag(rx[i]!);
      w.zigzag(ry[i]!);
      w.varint(dt[i]!);
      w.zigzag(dp[i]!);
      w.zigzag(dtl[i]!);
      w.zigzag(dor[i]!);
    }
  }
  return w.done();
}

export function decodePoints(bytes: Uint8Array): InkPoint[] {
  const r = new Reader(bytes);
  const version = r.byte();
  if (version !== CODEC_VERSION) throw new Error(`ink codec: unsupported version ${version}`);
  const o = r.byte();
  const q = o & 0x0f;
  const dod = (o & 0x10) !== 0;
  const columnar = (o & 0x20) !== 0;
  const rle = (o & 0x40) !== 0;
  const rice = (o & 0x80) !== 0;
  const n = r.varint();
  if (n === 0) return [];
  const x = [r.zigzag()];
  const y = [r.zigzag()];
  const p = [r.byte()];
  const tl = [r.byte()];
  const or = [r.byte()];
  const t = [0];
  if (n > 1) {
    const m = n - 1;
    let rx: number[] = [];
    let ry: number[] = [];
    let dt: number[] = [];
    let dp: number[] = [];
    let dtl: number[] = [];
    let dor: number[] = [];
    if (rice) {
      const k01 = r.byte();
      const k23 = r.byte();
      const k45 = r.byte();
      const ks = [k01 >> 4, k01 & 15, k23 >> 4, k23 & 15, k45 >> 4, k45 & 15];
      const br = new BitReader(bytes, r.pos);
      const rd = (ci: number): number[] => Array.from({ length: m }, () => unzz(riceRead(br, ks[ci]!)));
      rx = rd(0);
      ry = rd(1);
      dt = rd(2).map((v) => v + 4);
      dp = rd(3);
      dtl = rd(4);
      dor = rd(5);
    } else if (columnar) {
      for (let i = 0; i < m; i++) rx.push(r.zigzag());
      for (let i = 0; i < m; i++) ry.push(r.zigzag());
      for (let i = 0; i < m; i++) dt.push(r.varint());
      dp = readSlow(r, m, rle);
      dtl = readSlow(r, m, rle);
      dor = readSlow(r, m, rle);
    } else {
      for (let i = 0; i < m; i++) {
        rx.push(r.zigzag());
        ry.push(r.zigzag());
        dt.push(r.varint());
        dp.push(r.zigzag());
        dtl.push(r.zigzag());
        dor.push(r.zigzag());
      }
    }
    for (let i = 1; i < n; i++) {
      const j = i - 1;
      x.push(dod && i >= 2 ? 2 * x[i - 1]! - x[i - 2]! + rx[j]! : x[i - 1]! + rx[j]!);
      y.push(dod && i >= 2 ? 2 * y[i - 1]! - y[i - 2]! + ry[j]! : y[i - 1]! + ry[j]!);
      t.push(t[i - 1]! + dt[j]!);
      p.push(p[i - 1]! + dp[j]!);
      tl.push(tl[i - 1]! + dtl[j]!);
      or.push((((or[i - 1]! + dor[j]!) % 256) + 256) % 256);
    }
  }
  const scale = 2 ** q;
  const out: InkPoint[] = [];
  for (let i = 0; i < n; i++) {
    out.push({ x: x[i]! / scale, y: y[i]! / scale, t: t[i]!, pressure: p[i]! / 255, tilt: (tl[i]! / 255) * HALF_PI, orientation: (or[i]! / 255) * TWO_PI });
  }
  return out;
}

/** Worst-case absolute reconstruction error per channel between original and decoded points. */
export function maxError(a: InkPoint[], b: InkPoint[]): { pos: number; pressure: number; tilt: number; orientation: number; t: number } {
  let pos = 0;
  let pressure = 0;
  let tilt = 0;
  let orientation = 0;
  let t = 0;
  for (let i = 0; i < a.length; i++) {
    pos = Math.max(pos, Math.abs(a[i]!.x - b[i]!.x), Math.abs(a[i]!.y - b[i]!.y));
    pressure = Math.max(pressure, Math.abs(a[i]!.pressure - b[i]!.pressure));
    tilt = Math.max(tilt, Math.abs(a[i]!.tilt - b[i]!.tilt));
    let od = Math.abs(a[i]!.orientation - b[i]!.orientation);
    od = Math.min(od, TWO_PI - od);
    orientation = Math.max(orientation, od);
    t = Math.max(t, Math.abs(a[i]!.t - b[i]!.t));
  }
  return { pos, pressure, tilt, orientation, t };
}
