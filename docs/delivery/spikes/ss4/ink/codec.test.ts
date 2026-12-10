import { describe, expect, it } from 'vitest';
import { Rng } from './src/rng.ts';
import { decodePoints, encodePoints, maxError, DEFAULT_OPTIONS, type CodecOptions } from './src/codec.ts';
import { loadFixture } from './src/fixture.ts';
import type { InkPoint } from './src/types.ts';

const ALL: CodecOptions[] = [];
for (const q of [4, 5, 6]) for (const dod of [false, true]) for (const [columnar, rle, rice] of [[false, false, false], [true, true, false], [true, false, false], [true, false, true]] as const) ALL.push({ q, dod, columnar, rle, rice });

const err = (q: number) => 0.5 / 2 ** q + 1e-9;

describe('ink point codec', () => {
  it('round-trips the dense page for every option set within the quantisation bounds', () => {
    const { strokes } = loadFixture('dense-page');
    const sample = strokes.filter((_, i) => i % 7 === 0);
    for (const o of ALL) {
      for (const s of sample) {
        const dec = decodePoints(encodePoints(s.points, o));
        expect(dec.length).toBe(s.points.length);
        const e = maxError(s.points, dec);
        expect(e.pos).toBeLessThanOrEqual(err(o.q));
        expect(e.pressure).toBeLessThanOrEqual(0.5 / 255 + 1e-9);
        expect(e.tilt).toBeLessThanOrEqual(((Math.PI / 2) * 0.5) / 255 + 1e-9);
        expect(e.orientation).toBeLessThanOrEqual((Math.PI * 2 * 0.5) / 255 + 1e-9);
        expect(e.t).toBe(0);
      }
    }
  });

  it('round-trips every fixture stroke with the default options', () => {
    for (const name of ['dense-page', 'highlighter', 'shapes']) {
      const { strokes } = loadFixture(name);
      for (const s of strokes) {
        const dec = decodePoints(encodePoints(s.points, DEFAULT_OPTIONS));
        expect(maxError(s.points, dec).pos).toBeLessThanOrEqual(err(DEFAULT_OPTIONS.q));
        expect(dec.map((p) => p.t)).toEqual(s.points.map((p) => p.t));
      }
    }
  });

  it('is stable: re-encoding decoded points yields identical bytes (idempotent quantisation)', () => {
    const { strokes } = loadFixture('dense-page');
    for (const s of strokes.slice(0, 200)) {
      const a = encodePoints(s.points, DEFAULT_OPTIONS);
      const b = encodePoints(decodePoints(a), DEFAULT_OPTIONS);
      expect(Array.from(b)).toEqual(Array.from(a));
    }
  });

  it('handles 0, 1, 2 point strokes and a single-point dot', () => {
    const p = (x: number, y: number, t: number): InkPoint => ({ x, y, t, pressure: 0.5, tilt: 0.7, orientation: 3.9 });
    for (const o of ALL) {
      expect(decodePoints(encodePoints([], o))).toEqual([]);
      expect(decodePoints(encodePoints([p(1, 2, 0)], o)).length).toBe(1);
      const two = decodePoints(encodePoints([p(1, 2, 0), p(1.5, 2.5, 4)], o));
      expect(two.length).toBe(2);
      expect(two[1]!.t).toBe(4);
    }
  });

  it('handles extreme values: large coordinates, negative coordinates, big jumps, wrapped orientation, time gaps, pressure 0 and 1', () => {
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
    for (const p of pts) p.t -= t0; // the codec stores time as an offset from the first sample
    for (const o of ALL) {
      const dec = decodePoints(encodePoints(pts, o));
      const e = maxError(pts, dec);
      expect(e.pos).toBeLessThanOrEqual(err(o.q));
      expect(e.t).toBe(0);
      expect(e.orientation).toBeLessThanOrEqual((Math.PI * 2 * 0.5) / 255 + 1e-9);
    }
  });

  it('rejects an unknown version and truncated input', () => {
    const { strokes } = loadFixture('shapes');
    const enc = encodePoints(strokes[0]!.points, DEFAULT_OPTIONS);
    const bad = enc.slice();
    bad[0] = 99;
    expect(() => decodePoints(bad)).toThrow(/version/);
    expect(() => decodePoints(enc.slice(0, Math.floor(enc.length / 2)))).toThrow();
  });

  it('is smaller than the float32 baseline by a wide margin (default options, dense page)', () => {
    const { strokes } = loadFixture('dense-page');
    let bytes = 0;
    let pts = 0;
    for (const s of strokes) {
      bytes += encodePoints(s.points, DEFAULT_OPTIONS).length;
      pts += s.points.length;
    }
    expect(bytes / pts).toBeLessThan(3.5); // measured 2.89 B/point at 1/32
    expect(bytes).toBeLessThan(pts * 24 * 0.2);
  });
});
