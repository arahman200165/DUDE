/**
 * Stroke point codec (PD-219). One stroke's points become one `Uint8Array`, written once.
 *
 * Layout (version 1):
 *   byte 0   version
 *   byte 1   options: bits 0-3 position fraction bits Q (positions are in 1/2^Q unit), bit 4 delta-of-delta prediction,
 *            bit 5 columnar layout, bit 6 zero-run-length on the pressure, tilt and orientation columns, bit 7 Rice packing
 *   varint   point count
 *   zigzag varint x0 and y0 (absolute, quantised), then one byte each for pressure, tilt and orientation (8-bit, absolute)
 *   points 1 to n-1, per the options. The default (Rice) mode writes three bytes of Golomb-Rice parameters and then six
 *   bit-packed residual columns in the order x, y, time delta (minus 4 ms), pressure, tilt, orientation.
 *
 * Quantisation: positions to 1/2^Q unit (the residual is taken between quantised values, so the error never accumulates),
 * pressure 0 to 1 and tilt 0 to PI/2 and orientation 0 to 2 PI to 8 bits (the orientation delta wraps), time as an exact
 * integer-millisecond offset from the first sample. The default 1/32 unit with Rice packing costs about 2.9 bytes per point.
 *
 * The options byte makes a blob self-describing, so a finer grid can be selected later without a format change.
 */
import type { InkPoint } from './types.js';

export interface CodecOptions {
  /** Position fraction bits: 4 is 1/16, 5 is 1/32, 6 is 1/64 unit. */
  q: number;
  /** Delta-of-delta (linear prediction) for positions. */
  dod: boolean;
  /** Columnar layout (all x residuals, then all y, and so on) instead of interleaved. */
  columnar: boolean;
  /** Zero-run-length on the three slow channels (varint columnar mode only). */
  rle: boolean;
  /** Golomb-Rice bit packing of every residual column (overrides `columnar` and `rle`). */
  rice?: boolean;
}

export const CODEC_VERSION = 1;
export const DEFAULT_CODEC_OPTIONS: Readonly<CodecOptions> = Object.freeze({ q: 5, dod: true, columnar: true, rle: true, rice: true });
/** The most points one blob may declare when decoding, so a corrupt count cannot allocate without bound. */
export const MAX_DECODED_POINTS = 1 << 20;

const TWO_PI = Math.PI * 2;
const HALF_PI = Math.PI / 2;
const RICE_MAX_QUOTIENT = 24;
const RICE_ESCAPE_BITS = 32;
const MAX_ESCAPE = 2 ** RICE_ESCAPE_BITS;

class ByteWriter {
  private buf = new Uint8Array(256);
  private len = 0;
  private grow(n: number): void {
    if (this.len + n <= this.buf.length) return;
    let cap = this.buf.length * 2;
    while (cap < this.len + n) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }
  byte(v: number): void {
    this.grow(1);
    this.buf[this.len++] = v & 0xff;
  }
  varint(v: number): void {
    this.grow(8);
    while (v >= 0x80) {
      this.buf[this.len++] = (v % 128) | 0x80;
      v = Math.floor(v / 128);
    }
    this.buf[this.len++] = v;
  }
  zigzag(v: number): void {
    this.varint(zz(v));
  }
  done(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

class ByteReader {
  pos = 0;
  constructor(readonly buf: Uint8Array) {}
  byte(): number {
    if (this.pos >= this.buf.length) throw new Error('ink codec: truncated');
    return this.buf[this.pos++]!;
  }
  varint(): number {
    let result = 0;
    let mul = 1;
    for (let i = 0; i < 8; i++) {
      const b = this.byte();
      result += (b & 0x7f) * mul;
      if (b < 0x80) return result;
      mul *= 128;
    }
    throw new Error('ink codec: varint too long');
  }
  zigzag(): number {
    return unzz(this.varint());
  }
}

class BitWriter {
  private readonly bytes: number[] = [];
  private cur = 0;
  private n = 0;
  bit(b: number): void {
    this.cur = (this.cur << 1) | b;
    if (++this.n === 8) {
      this.bytes.push(this.cur);
      this.cur = 0;
      this.n = 0;
    }
  }
  /** Write the low `count` bits of a non-negative integer below 2^32, most significant first. */
  bits(v: number, count: number): void {
    for (let i = count - 1; i >= 0; i--) this.bit(Math.floor(v / 2 ** i) % 2);
  }
  finish(): number[] {
    if (this.n > 0) this.bytes.push(this.cur << (8 - this.n));
    return this.bytes;
  }
}

class BitReader {
  private pos = 0;
  constructor(
    private readonly buf: Uint8Array,
    private readonly start: number,
  ) {}
  bit(): number {
    const byte = this.start + (this.pos >> 3);
    if (byte >= this.buf.length) throw new Error('ink codec: truncated bits');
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

const zz = (v: number): number => (v >= 0 ? v * 2 : -v * 2 - 1);
const unzz = (u: number): number => (u % 2 === 0 ? u / 2 : -(u + 1) / 2);
const quantise8 = (v: number, max: number): number => Math.min(255, Math.max(0, Math.round((v / max) * 255)));

function riceCost(values: number[], k: number): number {
  let bits = 0;
  const div = 2 ** k;
  for (const v of values) {
    const q = Math.floor(v / div);
    bits += q < RICE_MAX_QUOTIENT ? q + 1 + k : RICE_MAX_QUOTIENT + RICE_ESCAPE_BITS;
  }
  return bits;
}
function bestRiceK(values: number[]): number {
  let best = 0;
  let bestCost = Infinity;
  for (let k = 0; k < 16; k++) {
    const c = riceCost(values, k);
    if (c < bestCost) {
      bestCost = c;
      best = k;
    }
  }
  return best;
}
function riceWrite(w: BitWriter, u: number, k: number): void {
  const q = Math.floor(u / 2 ** k);
  if (q < RICE_MAX_QUOTIENT) {
    for (let i = 0; i < q; i++) w.bit(1);
    w.bit(0);
    w.bits(u % 2 ** k, k);
  } else {
    for (let i = 0; i < RICE_MAX_QUOTIENT; i++) w.bit(1);
    w.bits(u, RICE_ESCAPE_BITS);
  }
}
function riceRead(r: BitReader, k: number): number {
  let q = 0;
  while (q < RICE_MAX_QUOTIENT && r.bit() === 1) q++;
  if (q === RICE_MAX_QUOTIENT) return r.bits(RICE_ESCAPE_BITS);
  return q * 2 ** k + r.bits(k);
}

interface Quantised {
  x: number[];
  y: number[];
  t: number[];
  p: number[];
  tl: number[];
  o: number[];
}

function quantise(points: readonly InkPoint[], q: number): Quantised {
  const scale = 2 ** q;
  const out: Quantised = { x: [], y: [], t: [], p: [], tl: [], o: [] };
  for (const pt of points) {
    if (!Number.isFinite(pt.x + pt.y + pt.t + pt.pressure + pt.tilt + pt.orientation)) throw new Error('ink codec: non-finite point value');
    out.x.push(Math.round(pt.x * scale));
    out.y.push(Math.round(pt.y * scale));
    out.t.push(Math.round(pt.t));
    out.p.push(quantise8(pt.pressure, 1));
    out.tl.push(quantise8(pt.tilt, HALF_PI));
    out.o.push(quantise8(((pt.orientation % TWO_PI) + TWO_PI) % TWO_PI, TWO_PI));
  }
  return out;
}

/** Residual stream of positions: the difference to the previous value, or to the linear prediction (delta-of-delta). */
function residuals(v: number[], dod: boolean): number[] {
  const r: number[] = [];
  for (let i = 1; i < v.length; i++) r.push(!dod || i < 2 ? v[i]! - v[i - 1]! : v[i]! - (2 * v[i - 1]! - v[i - 2]!));
  return r;
}

function writeSlow(w: ByteWriter, deltas: number[], rle: boolean): void {
  if (!rle) {
    for (const d of deltas) w.zigzag(d);
    return;
  }
  // a zero delta is followed by the count of further zeros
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

function readSlow(r: ByteReader, n: number, rle: boolean): number[] {
  const out: number[] = [];
  while (out.length < n) {
    const d = r.zigzag();
    out.push(d);
    if (rle && d === 0) {
      let run = r.varint();
      // A hostile run (a varint reaches 2^56) must be refused before it is expanded: it can never fit in what is left of the column.
      if (run > n - out.length) throw new Error('ink codec: run overflow');
      while (run-- > 0) out.push(0);
    }
  }
  if (out.length !== n) throw new Error('ink codec: run overflow');
  return out;
}

export function encodePoints(points: readonly InkPoint[], opt: Readonly<CodecOptions> = DEFAULT_CODEC_OPTIONS): Uint8Array {
  if (!Number.isInteger(opt.q) || opt.q < 0 || opt.q > 15) throw new Error('ink codec: position bits must be 0 to 15');
  const n = points.length;
  const w = new ByteWriter();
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
    for (const c of cols) for (const u of c) if (u >= MAX_ESCAPE) throw new Error('ink codec: residual out of range');
    const ks = cols.map(bestRiceK);
    w.byte((ks[0]! << 4) | ks[1]!);
    w.byte((ks[2]! << 4) | ks[3]!);
    w.byte((ks[4]! << 4) | ks[5]!);
    const bw = new BitWriter();
    cols.forEach((c, ci) => c.forEach((u) => riceWrite(bw, u, ks[ci]!)));
    for (const b of bw.finish()) w.byte(b);
  } else if (opt.columnar) {
    for (const v of rx) w.zigzag(v);
    for (const v of ry) w.zigzag(v);
    for (const v of dt) w.zigzag(v);
    writeSlow(w, dp, opt.rle);
    writeSlow(w, dtl, opt.rle);
    writeSlow(w, dor, opt.rle);
  } else {
    for (let i = 0; i < n - 1; i++) {
      w.zigzag(rx[i]!);
      w.zigzag(ry[i]!);
      w.zigzag(dt[i]!);
      w.zigzag(dp[i]!);
      w.zigzag(dtl[i]!);
      w.zigzag(dor[i]!);
    }
  }
  return w.done();
}

export function decodePoints(bytes: Uint8Array): InkPoint[] {
  const r = new ByteReader(bytes);
  const version = r.byte();
  if (version !== CODEC_VERSION) throw new Error(`ink codec: unsupported version ${version}`);
  const o = r.byte();
  const q = o & 0x0f;
  const dod = (o & 0x10) !== 0;
  const columnar = (o & 0x20) !== 0;
  const rle = (o & 0x40) !== 0;
  const rice = (o & 0x80) !== 0;
  const n = r.varint();
  if (n > MAX_DECODED_POINTS) throw new Error('ink codec: point count too large');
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
      const column = (ci: number): number[] => Array.from({ length: m }, () => unzz(riceRead(br, ks[ci]!)));
      rx = column(0);
      ry = column(1);
      dt = column(2).map((v) => v + 4);
      dp = column(3);
      dtl = column(4);
      dor = column(5);
    } else if (columnar) {
      for (let i = 0; i < m; i++) rx.push(r.zigzag());
      for (let i = 0; i < m; i++) ry.push(r.zigzag());
      for (let i = 0; i < m; i++) dt.push(r.zigzag());
      dp = readSlow(r, m, rle);
      dtl = readSlow(r, m, rle);
      dor = readSlow(r, m, rle);
    } else {
      for (let i = 0; i < m; i++) {
        rx.push(r.zigzag());
        ry.push(r.zigzag());
        dt.push(r.zigzag());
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
    out.push({
      x: x[i]! / scale,
      y: y[i]! / scale,
      t: t[i]!,
      pressure: Math.min(1, Math.max(0, p[i]! / 255)),
      tilt: (Math.min(255, Math.max(0, tl[i]!)) / 255) * HALF_PI,
      orientation: (or[i]! / 255) * TWO_PI,
    });
  }
  return out;
}

/** Worst-case absolute reconstruction error per channel between original and decoded points (orientation wraps). */
export function maxPointError(a: readonly InkPoint[], b: readonly InkPoint[]): { pos: number; pressure: number; tilt: number; orientation: number; t: number } {
  let pos = 0;
  let pressure = 0;
  let tilt = 0;
  let orientation = 0;
  let t = 0;
  for (let i = 0; i < a.length; i++) {
    pos = Math.max(pos, Math.abs(a[i]!.x - b[i]!.x), Math.abs(a[i]!.y - b[i]!.y));
    pressure = Math.max(pressure, Math.abs(a[i]!.pressure - b[i]!.pressure));
    tilt = Math.max(tilt, Math.abs(a[i]!.tilt - b[i]!.tilt));
    const od = Math.abs(a[i]!.orientation - b[i]!.orientation);
    orientation = Math.max(orientation, Math.min(od, TWO_PI - od));
    t = Math.max(t, Math.abs(a[i]!.t - b[i]!.t));
  }
  return { pos, pressure, tilt, orientation, t };
}
