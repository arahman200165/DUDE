import { describe, expect, it } from 'vitest';
import { CODEC_VERSION, DEFAULT_CODEC_OPTIONS, decodePoints, encodePoints, maxPointError, type CodecOptions } from './codec.js';
import { Rng } from './__fixtures__/rng.js';
import { syntheticPage } from './__fixtures__/synthetic.js';
import type { InkPoint } from './types.js';

const ALL: CodecOptions[] = [];
for (const q of [4, 5, 6]) {
  for (const dod of [false, true]) {
    for (const [columnar, rle, rice] of [[false, false, false], [true, true, false], [true, false, false], [true, false, true]] as const) ALL.push({ q, dod, columnar, rle, rice });
  }
}
const posBound = (q: number): number => 0.5 / 2 ** q + 1e-9;
const page = syntheticPage(11, 260);

describe('ink point codec', () => {
  it('writes the version at byte 0 and the options at byte 1 (self-describing)', () => {
    const enc = encodePoints(page[0]!.points);
    expect(enc[0]).toBe(CODEC_VERSION);
    expect(CODEC_VERSION).toBe(1);
    // q = 5, delta-of-delta, columnar, rle, rice
    expect(enc[1]).toBe(0x5 | 0x10 | 0x20 | 0x40 | 0x80);
    expect(DEFAULT_CODEC_OPTIONS.q).toBe(5);
  });

  it('round-trips synthetic strokes for every option set within the quantisation bounds', () => {
    for (const o of ALL) {
      for (const s of page.filter((_, i) => i % 5 === 0)) {
        const dec = decodePoints(encodePoints(s.points, o));
        expect(dec.length).toBe(s.points.length);
        const e = maxPointError(s.points, dec);
        expect(e.pos).toBeLessThanOrEqual(posBound(o.q));
        expect(e.pressure).toBeLessThanOrEqual(0.5 / 255 + 1e-9);
        expect(e.tilt).toBeLessThanOrEqual(((Math.PI / 2) * 0.5) / 255 + 1e-9);
        expect(e.orientation).toBeLessThanOrEqual((Math.PI * 2 * 0.5) / 255 + 1e-9);
        expect(e.t).toBe(0);
      }
    }
  });

  it('is idempotent: re-encoding decoded points yields identical bytes', () => {
    for (const s of page.slice(0, 120)) {
      const a = encodePoints(s.points);
      expect(Array.from(encodePoints(decodePoints(a)))).toEqual(Array.from(a));
    }
  });

  it('handles 0, 1 and 2 point strokes', () => {
    const p = (x: number, y: number, t: number): InkPoint => ({ x, y, t, pressure: 0.5, tilt: 0.7, orientation: 3.9 });
    for (const o of ALL) {
      expect(decodePoints(encodePoints([], o))).toEqual([]);
      expect(decodePoints(encodePoints([p(1, 2, 0)], o)).length).toBe(1);
      const two = decodePoints(encodePoints([p(1, 2, 0), p(1.5, 2.5, 4)], o));
      expect(two.length).toBe(2);
      expect(two[1]!.t).toBe(4);
    }
  });

  it('handles extreme values: large and negative coordinates, jumps, wrapped orientation, time gaps, pressure 0 and 1', () => {
    const rng = new Rng(5);
    const pts: InkPoint[] = [];
    let t = 0;
    for (let i = 0; i < 400; i++) {
      t += rng.next() < 0.05 ? rng.int(100, 60000) : rng.int(3, 6);
      pts.push({
        x: rng.range(-5000, 20000) * (rng.next() < 0.1 ? 1 : 0.01),
        y: rng.range(-5000, 20000) * (rng.next() < 0.1 ? 1 : 0.01),
        t,
        pressure: rng.next() < 0.2 ? (rng.next() < 0.5 ? 0 : 1) : rng.next(),
        tilt: rng.range(0, Math.PI / 2),
        orientation: rng.next() < 0.3 ? rng.range(0, 0.02) : rng.range(Math.PI * 2 - 0.02, Math.PI * 2),
      });
    }
    const t0 = pts[0]!.t;
    for (const p of pts) p.t -= t0;
    for (const o of ALL) {
      const e = maxPointError(pts, decodePoints(encodePoints(pts, o)));
      expect(e.pos).toBeLessThanOrEqual(posBound(o.q));
      expect(e.t).toBe(0);
      expect(e.orientation).toBeLessThanOrEqual((Math.PI * 2 * 0.5) / 255 + 1e-9);
    }
  });

  it('rejects an unknown version, truncated input, an absurd count and non-finite values', () => {
    const enc = encodePoints(page[0]!.points);
    const bad = enc.slice();
    bad[0] = 99;
    expect(() => decodePoints(bad)).toThrow(/version/);
    expect(() => decodePoints(enc.slice(0, Math.floor(enc.length / 2)))).toThrow();
    expect(() => decodePoints(new Uint8Array([CODEC_VERSION, 0x05, 0xff, 0xff, 0xff, 0xff, 0x0f]))).toThrow(/too large/);
    expect(() => encodePoints([{ x: NaN, y: 0, t: 0, pressure: 0, tilt: 0, orientation: 0 }])).toThrow(/non-finite/);
  });

  it('is much smaller than float32 samples (about 3 bytes per point at the default 1/32 unit)', () => {
    let bytes = 0;
    let pts = 0;
    for (const s of page) {
      bytes += encodePoints(s.points).length;
      pts += s.points.length;
    }
    expect(bytes / pts).toBeLessThan(4);
    expect(bytes).toBeLessThan(pts * 24 * 0.2);
  });

  it('is deterministic: the same points always give the same bytes', () => {
    const a = encodePoints(page[3]!.points);
    const b = encodePoints(page[3]!.points);
    expect(Array.from(a)).toEqual(Array.from(b));
  });
});
