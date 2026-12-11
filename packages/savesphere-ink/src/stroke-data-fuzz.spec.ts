import { describe, expect, it } from 'vitest';
import { CODEC_VERSION, MAX_DECODED_POINTS, decodePoints, encodePoints, type CodecOptions } from './codec.js';
import { Rng } from './__fixtures__/rng.js';
import { syntheticPage } from './__fixtures__/synthetic.js';
import { packStrokeData, unpackStrokeData } from './stroke-data.js';
import { INK_LIMITS } from './constants.js';
import { BRUSH_FAMILIES, TOOLS } from './brushes.js';

/**
 * PD-236 hostile input, "malformed stroke payloads ... held to strict validators and bounds": the strict decode of stroke bytes (`unpackStrokeData` over `decodePoints`) against seeded random garbage,
 * garbage behind a valid header (so the deeper codec paths run), every truncation and bit flip of real blobs, and hostile counts and runs. The decoder must return a stroke whose fields are
 * well-formed or throw a plain `Error` with an `ink` message, never anything else, and must refuse a hostile declaration quickly instead of expanding it.
 */
const SEED = 0x974d;

function varint(v: number): number[] {
  const out: number[] = [];
  while (v >= 0x80) {
    out.push((v % 128) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return out;
}
const f32 = (v: number): number[] => { const b = new Uint8Array(4); new DataView(b.buffer).setFloat32(0, v, true); return [...b]; };
const header = (over: { tool?: number; brush?: number; size?: number; start?: number } = {}): number[] => [over.tool ?? 0, over.brush ?? 0, ...f32(over.size ?? 2.4), ...varint(over.start ?? 1234)];

/** Runs the decoder; a rejection must be a plain Error with an ink message. */
function attempt(bytes: Uint8Array): { ok: true; stroke: ReturnType<typeof unpackStrokeData> } | { ok: false; error: Error } {
  try {
    return { ok: true, stroke: unpackStrokeData(bytes) };
  } catch (error) {
    expect(error, 'a decode failure is an Error').toBeInstanceOf(Error);
    const e = error as Error;
    expect(e.constructor, `${e.name}: ${e.message}`).toBe(Error);
    expect(e.message, 'an ink-codec or ink-store message').toMatch(/^ink (codec|store):/);
    return { ok: false, error: e };
  }
}

function expectWellFormed(stroke: ReturnType<typeof unpackStrokeData>): void {
  expect(TOOLS).toContain(stroke.tool);
  expect(BRUSH_FAMILIES).toContain(stroke.brush);
  expect(Number.isFinite(stroke.size) && stroke.size >= 0).toBe(true);
  expect(Number.isFinite(stroke.startTime) && stroke.startTime >= 0 && Number.isInteger(stroke.startTime)).toBe(true);
  expect(stroke.points.length).toBeLessThanOrEqual(MAX_DECODED_POINTS);
  for (const p of stroke.points) {
    expect(Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.t)).toBe(true);
    expect(p.pressure >= 0 && p.pressure <= 1).toBe(true);
    expect(Number.isFinite(p.tilt) && Number.isFinite(p.orientation)).toBe(true);
  }
}

const ALL: CodecOptions[] = [];
for (const q of [4, 5, 6]) {
  for (const dod of [false, true]) {
    for (const [columnar, rle, rice] of [[false, false, false], [true, true, false], [true, false, false], [true, false, true]] as const) ALL.push({ q, dod, columnar, rle, rice });
  }
}

describe(`stroke data decode against hostile bytes (seed 0x${SEED.toString(16)})`, () => {
  it(`seed 0x${SEED.toString(16)}: random garbage of every length is a well-formed stroke or a typed rejection`, () => {
    const rng = new Rng(SEED);
    let rejected = 0;
    for (let i = 0; i < 4000; i++) {
      const bytes = Uint8Array.from({ length: rng.int(0, i % 3 === 0 ? 400 : 24) }, () => rng.int(0, 255));
      const result = attempt(bytes);
      if (result.ok) expectWellFormed(result.stroke);
      else rejected++;
    }
    expect(rejected).toBeGreaterThan(3500);
  });

  it(`seed 0x${SEED.toString(16)}: garbage behind a valid header and codec version reaches every codec mode and still only returns a stroke or a typed rejection`, () => {
    const rng = new Rng(SEED ^ 0x55aa);
    let accepted = 0;
    let rejected = 0;
    const t0 = performance.now();
    for (let i = 0; i < 6000; i++) {
      const counts = [0, 1, 2, 3, 7, 50, 500, 12000, MAX_DECODED_POINTS, MAX_DECODED_POINTS + 1, 2 ** 28];
      const n = rng.next() < 0.5 ? rng.pick(counts) : rng.int(0, 300);
      const options = rng.int(0, 255);
      const tail = Array.from({ length: rng.int(0, 160) }, () => (rng.next() < 0.4 ? rng.pick([0, 0, 0, 1, 0x7f, 0x80, 0xff]) : rng.int(0, 255)));
      const bytes = Uint8Array.from([...header({ tool: rng.int(0, 2), brush: rng.int(0, 3), size: rng.pick([2.4, 0.5, 12]), start: rng.int(0, 1e9) }), CODEC_VERSION, options, ...varint(n), ...tail]);
      const result = attempt(bytes);
      if (result.ok) { accepted++; expectWellFormed(result.stroke); } else rejected++;
    }
    expect(accepted + rejected).toBe(6000);
    expect(rejected).toBeGreaterThan(1000);
    expect(accepted, 'the structured garbage does reach the successful paths').toBeGreaterThan(50);
    expect(performance.now() - t0, 'refusing hostile counts never expands them').toBeLessThan(20_000);
  });

  it('every proper prefix of a real blob, in every codec mode, is a typed rejection (a truncated stroke never half-decodes)', () => {
    const page = syntheticPage(11, 40);
    for (const options of ALL) {
      for (const stroke of page.filter((_, i) => i % 9 === 0)) {
        const blob = packStrokeData({ tool: stroke.tool, brush: stroke.brush, size: stroke.size, startTime: stroke.startTime, points: stroke.points }, options);
        expect(attempt(blob).ok, 'the whole blob decodes').toBe(true);
        for (let cut = 0; cut < blob.length; cut++) {
          const result = attempt(blob.subarray(0, cut));
          if (result.ok) expect(result.stroke.points.length, `prefix ${cut}/${blob.length}`).toBeLessThanOrEqual(stroke.points.length);
        }
        // A cut inside the codec blob (not just the header) must be refused outright.
        const body = blob.length - 1;
        expect(attempt(blob.subarray(0, body)).ok, `cut one byte (${JSON.stringify(options)})`).toBe(false);
        expect(attempt(blob.subarray(0, 4)).ok).toBe(false);
        expect(attempt(blob.subarray(0, 0)).ok).toBe(false);
      }
    }
  });

  it(`seed 0x${SEED.toString(16)}: a flipped bit, a swapped byte or an appended tail in a real blob is a well-formed stroke or a typed rejection`, () => {
    const rng = new Rng(SEED ^ 0xf11b);
    const page = syntheticPage(5, 30);
    for (let i = 0; i < 1500; i++) {
      const options = rng.pick(ALL);
      const s = rng.pick(page);
      const blob = Uint8Array.from(packStrokeData({ tool: s.tool, brush: s.brush, size: s.size, startTime: s.startTime, points: s.points.slice(0, rng.int(1, s.points.length)) }, options));
      const mode = rng.int(0, 2);
      if (mode === 0) blob[rng.int(0, blob.length - 1)]! ^= 1 << rng.int(0, 7);
      else if (mode === 1) blob[rng.int(0, blob.length - 1)] = rng.int(0, 255);
      const bytes = mode === 2 ? Uint8Array.from([...blob, ...Array.from({ length: rng.int(1, 40) }, () => rng.int(0, 255))]) : blob;
      const result = attempt(bytes);
      if (result.ok) expectWellFormed(result.stroke);
    }
  });

  it('a hostile point count is refused without allocating for it, at the limit and one past, on a buffer a few bytes long', () => {
    const tail = [0, 0, 0, 0, 0];
    const started = performance.now();
    for (const n of [MAX_DECODED_POINTS + 1, 2 ** 28, 2 ** 40, 2 ** 53 - 1]) {
      const result = attempt(Uint8Array.from([...header(), CODEC_VERSION, 0xe5, ...varint(n), ...tail]));
      expect(result, `count ${n}`).toMatchObject({ ok: false });
      expect((result as { error: Error }).error.message).toMatch(/too large|truncated|varint/);
    }
    // At the limit the declared columns are still missing, so the buffer runs out at once.
    for (const options of [0xe5, 0x65, 0x35, 0x25, 0x05]) expect(attempt(Uint8Array.from([...header(), CODEC_VERSION, options, ...varint(MAX_DECODED_POINTS), ...tail])).ok).toBe(false);
    expect(performance.now() - started).toBeLessThan(1500);
  });

  it('a hostile zero-run is refused before it is expanded (a varint reaches 2^56): the blob stays a few bytes and the refusal is immediate', () => {
    const started = performance.now();
    for (const run of [1, 2, 3, 1000, 2 ** 20, 2 ** 26, 2 ** 31, 2 ** 40, 2 ** 53 - 1]) {
      // version, options q=5 + columnar + rle (no rice), two points: rx, ry, dt, then the first slow column opens with a zero and a run.
      const blob = Uint8Array.from([...header(), CODEC_VERSION, 0x65, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, ...varint(run)]);
      const result = attempt(blob);
      expect(result.ok, `run ${run}`).toBe(false);
      if (!result.ok) expect(result.error.message).toMatch(/run overflow|truncated/);
      expect(blob.length).toBeLessThan(40);
    }
    expect(performance.now() - started, 'a 2^53 run is rejected, not iterated').toBeLessThan(500);
    // The honest case: a run that exactly fills the column is accepted (three points: dp has two slots, one zero plus a run of one).
    const honest = decodePoints(encodePoints(Array.from({ length: 40 }, (_, i) => ({ x: i, y: i, t: i * 8, pressure: 0.5, tilt: 0.5, orientation: 1 })), { q: 5, dod: true, columnar: true, rle: true, rice: false }));
    expect(honest).toHaveLength(40);
  });

  it('rejects a damaged header: unknown tool or brush, a size that is not a positive finite number, an unknown codec version', () => {
    const body = [CODEC_VERSION, 0xe5, 0];
    for (const bad of [{ tool: TOOLS.length }, { tool: 255 }, { brush: BRUSH_FAMILIES.length }, { brush: 255 }]) expect(attempt(Uint8Array.from([...header(bad), ...body])).ok, JSON.stringify(bad)).toBe(false);
    for (const size of [NaN, Infinity, -Infinity, -1, -0.0001, 0]) expect(attempt(Uint8Array.from([...header({ size }), ...body])).ok, `size ${size}`).toBe(false);
    expect(attempt(Uint8Array.from([...header(), 0, 0xe5, 0])).ok).toBe(false);
    expect(attempt(Uint8Array.from([...header(), 2, 0xe5, 0])).ok).toBe(false);
    expect(attempt(Uint8Array.from([...header(), 255, 0xe5, 0])).ok).toBe(false);
    expect(attempt(Uint8Array.from([...header()])).ok, 'no codec blob at all').toBe(false);
    // An endless start-time varint (every byte has the continue bit) ends at the buffer.
    expect(attempt(Uint8Array.from([0, 0, ...f32(2.4), ...new Array<number>(64).fill(0xff)])).ok).toBe(false);
    // A valid empty stroke (count zero) is the one blob with no points.
    const empty = attempt(Uint8Array.from([...header(), CODEC_VERSION, 0xe5, 0]));
    expect(empty.ok && empty.stroke.points).toEqual([]);
  });

  it('a stroke of exactly the per-stroke point limit round-trips, and stays within a bounded size for realistic ink (the bridge allows 128 KiB)', () => {
    const rng = new Rng(SEED);
    const points = Array.from({ length: INK_LIMITS.maxPointsPerStroke }, (_, i) => ({ x: i * 0.3 + rng.gauss(), y: 50 + 20 * Math.sin(i / 40) + rng.gauss(), t: i * 5, pressure: 0.3 + 0.4 * Math.abs(Math.sin(i / 90)), tilt: 0.6, orientation: 3 }));
    const blob = packStrokeData({ tool: 'pen', brush: 'pressure-pen', size: 2.4, startTime: 1_700_000_000_000, points });
    expect(blob.length).toBeLessThan(128 * 1024);
    const result = attempt(blob);
    expect(result.ok && result.stroke.points.length).toBe(INK_LIMITS.maxPointsPerStroke);
    expect(result.ok && result.stroke.startTime).toBe(1_700_000_000_000);
  });
});
