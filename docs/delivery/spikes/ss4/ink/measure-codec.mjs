// Codec measurements: bytes/point, bytes/stroke, bytes/page and worst reconstruction error per configuration.
import { writeFileSync, mkdirSync } from 'node:fs';
import { encodePoints, decodePoints, maxError } from './src/codec.ts';
/** Lossy thinning: keep a sample only if at least `ms` after the last kept one (always keep first and last). */
function thin(points, ms) {
  const out = [points[0]];
  for (let i = 1; i < points.length - 1; i++) if (points[i].t - out[out.length - 1].t >= ms) out.push(points[i]);
  if (points.length > 1) out.push(points[points.length - 1]);
  return out;
}
import { loadFixture } from './src/fixture.ts';

mkdirSync('out', { recursive: true });
const DENSITY = 3.0; // S25 Ultra is ~480 dpi = 3x CSS px
const configs = [];
for (const q of [4, 5, 6]) {
  configs.push({ name: `1/${2 ** q} interleaved delta`, o: { q, dod: false, columnar: false, rle: false } });
  configs.push({ name: `1/${2 ** q} interleaved dod`, o: { q, dod: true, columnar: false, rle: false } });
  configs.push({ name: `1/${2 ** q} columnar dod+rle`, o: { q, dod: true, columnar: true, rle: true } });
  configs.push({ name: `1/${2 ** q} columnar delta+rle`, o: { q, dod: false, columnar: true, rle: true } });
  configs.push({ name: `1/${2 ** q} rice dod`, o: { q, dod: true, columnar: true, rle: false, rice: true } });
  configs.push({ name: `1/${2 ** q} rice dod, thin 8ms`, o: { q, dod: true, columnar: true, rle: false, rice: true }, thin: 8 });
  configs.push({ name: `1/${2 ** q} rice delta`, o: { q, dod: false, columnar: true, rle: false, rice: true } });
}
const results = [];
for (const fxName of ['dense-page', 'highlighter', 'shapes']) {
  const { strokes } = loadFixture(fxName);
  const pts = strokes.reduce((a, s) => a + s.points.length, 0);
  const rawJson = strokes.reduce((a, s) => a + s.points.length * 6 * 4, 0); // float32 x6 baseline
  for (const c of configs) {
    let bytes = 0;
    let worst = { pos: 0, pressure: 0, tilt: 0, orientation: 0, t: 0 };
    const t0 = performance.now();
    const src = strokes.map((s) => (c.thin ? thin(s.points, c.thin) : s.points));
    const enc = src.map((p) => encodePoints(p, c.o));
    const tEnc = performance.now() - t0;
    const t1 = performance.now();
    strokes.forEach((s, i) => {
      bytes += enc[i].length;
      const dec = decodePoints(enc[i]);
      if (dec.length !== src[i].length) throw new Error('length mismatch');
      const e = maxError(src[i], dec);
      for (const k of Object.keys(worst)) worst[k] = Math.max(worst[k], e[k]);
    });
    const tDec = performance.now() - t1;
    results.push({
      fixture: fxName, config: c.name, strokes: strokes.length, points: pts, keptPoints: enc.length ? strokes.reduce((a, _, i) => a + decodePoints(enc[i]).length, 0) : 0, bytes,
      bytesPerPoint: +(bytes / pts).toFixed(3), bytesPerKeptPoint: 0, bytesPerStroke: +(bytes / strokes.length).toFixed(1),
      vsFloat32: +(bytes / rawJson).toFixed(3),
      maxPosErrUnits: +worst.pos.toFixed(5), maxPosErrDevicePx3x: +(worst.pos * DENSITY).toFixed(4),
      maxPressureErr: +worst.pressure.toFixed(5), maxTiltErrDeg: +((worst.tilt * 180) / Math.PI).toFixed(3),
      maxOrientErrDeg: +((worst.orientation * 180) / Math.PI).toFixed(3), maxTimeErrMs: worst.t,
      encodeMs: +tEnc.toFixed(1), decodeMs: +tDec.toFixed(1),
    });
  }
}
writeFileSync('out/codec-measure.json', JSON.stringify(results, null, 1));
const pad = (s, n) => String(s).padEnd(n);
console.log(pad('fixture', 12), pad('config', 26), pad('B/pt', 7), pad('B/stroke', 9), pad('bytes', 9), pad('vs f32', 7), pad('posErr', 8), pad('err px@3x', 10), pad('enc ms', 7), 'dec ms');
for (const r of results) console.log(pad(r.fixture, 12), pad(r.config, 26), pad(r.bytesPerPoint, 7), pad(r.bytesPerStroke, 9), pad(r.bytes, 9), pad(r.vsFloat32, 7), pad(r.maxPosErrUnits, 8), pad(r.maxPosErrDevicePx3x, 10), pad(r.encodeMs, 7), r.decodeMs);
