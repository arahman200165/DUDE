import { describe, expect, it } from 'vitest';
import { INK_RECOGNIZE_LIMITS, SYS_READ_METHODS } from "@dude-devtools/contracts/system/system-types";
import { validateSysCall } from './sys-validation';

/**
 * PD-236 "Bridge and IPC": the fuzzed validator spec for the `recognizeInk` method (Milestone 973). The renderer sends strokes as plain columns, never a path. Seeded mutation of valid
 * parameters (wrong types, missing and extra keys, non-finite and huge numbers, sparse and typed arrays, prototype-pollution keys, hostile lengths) must produce either rebuilt plain values
 * that meet the documented limits or a plain `Error`; never another error class, never a change to `Object.prototype`, and a rejection must be quick (no allocation proportional to a hostile length).
 * There is no language parameter (PD-229 fixes English): a `language` key is an undeclared key like any other.
 */
const SEED = 0x973a;
const CASES = 600;

function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
type Obj = Record<string, unknown>;
const pick = <T,>(r: () => number, list: readonly T[]): T => list[Math.floor(r() * list.length)]!;
const col = (n: number, f: (i: number) => number): number[] => Array.from({ length: n }, (_, i) => f(i));
const stroke = (n = 6, over: Obj = {}): Obj => ({ start: 1_700_000_000_000, x: col(n, (i) => i * 3), y: col(n, (i) => i * 2), t: col(n, (i) => i * 8), pressure: col(n, () => 0.5), ...over });
const valid = (): Obj => ({ strokes: [stroke(6), stroke(3, { start: 5 }), stroke(1)] });

class Hostile { x = 1; }
const sparse = (): number[] => { const a = new Array<number>(4); a[0] = 1; a[3] = 2; return a; };
const nulls = (): Obj => { const o = Object.create(null) as Obj; o['start'] = 0; return o; };
const polluted = (): Obj => JSON.parse('{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}}}') as Obj;
const hostile = (): unknown[] => [
  NaN, Infinity, -Infinity, -0, 1e308, -1e308, 2 ** 53, 2 ** 31, 2 ** 32, Number.MAX_VALUE, Number.MIN_VALUE, 1n, undefined, null, true, '1', '', 'C:\\ink.isf', [], {}, [[]], [1, 2],
  new Float32Array(4), new Float64Array(0), new Uint8Array(8), new Map(), new Set([1]), new Date(0), /x/, new Hostile(), Symbol('s'), () => 1, sparse(), nulls(), polluted(),
  { length: 4 }, { length: 2 ** 31 }, Object.assign(Object.create(Array.prototype) as number[], { length: 2 ** 31 }),
  ['__proto__'], new Array<number>(5), 'a'.repeat(10_000),
];

function mutateOnce(r: () => number, params: Obj): void {
  const strokes = params['strokes'] as Obj[];
  const roll = r();
  if (roll < 0.1) { params[pick(r, ['strokes', 'path', 'file', 'filePath', 'uri', 'image', 'png', 'language', 'lang', 'engine', 'isf', 'cwd', '__proto__x', 'constructor'])] = pick(r, hostile()); return; }
  if (roll < 0.14) { delete params['strokes']; return; }
  if (roll < 0.2) { params['strokes'] = pick(r, hostile()); return; }
  if (!Array.isArray(strokes) || strokes.length === 0) { params['strokes'] = [pick(r, hostile())]; return; }
  const index = Math.floor(r() * strokes.length);
  const target = strokes[index]!;
  if (typeof target !== 'object' || target === null) { strokes[index] = stroke(3); return; }
  if (roll < 0.28) { strokes[index] = pick(r, hostile()) as Obj; return; }
  if (roll < 0.34) { strokes.splice(index, 1); return; }
  if (roll < 0.4) { strokes.push(target, target); return; }
  const key = pick(r, ['start', 'x', 'y', 't', 'pressure']);
  if (roll < 0.62) { target[key] = pick(r, hostile()); return; }
  if (roll < 0.7) { delete target[key]; return; }
  if (roll < 0.78) { target[pick(r, ['path', 'file', 'filePath', 'uri', 'id', 'pen', 'tilt', 'orientation', 'width', 'color', '__proto__x', 'constructor'])] = pick(r, hostile()); return; }
  const column = target[key];
  if (Array.isArray(column) && column.length > 0) {
    const at = Math.floor(r() * column.length);
    const op = r();
    if (op < 0.5) column[at] = pick(r, hostile());
    else if (op < 0.7) column.splice(at, 1);
    else if (op < 0.85) column.push(column[0]);
    else column.length = at;
  } else if (typeof column === 'number') {
    target[key] = pick(r, [-1, 1.0000001, 1e7, -1e7, 86_400_001, 1e14 + 1, NaN, Infinity]);
  }
}

/** The documented limits, re-stated from the contract constants and the plan (PD-224): the oracle for an accepted mutant. */
function oracle(params: unknown): string | null {
  const c = INK_RECOGNIZE_LIMITS;
  if (typeof params !== 'object' || params === null || Array.isArray(params)) return 'params';
  const keys = Object.keys(params);
  if (keys.length !== 1 || keys[0] !== 'strokes') return `params keys ${keys.join(',')}`;
  const strokes = (params as { strokes: unknown }).strokes;
  if (!Array.isArray(strokes) || strokes.length > c.maxStrokes) return 'strokes';
  let total = 0;
  const finite = (v: unknown, lo: number, hi: number): boolean => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
  for (const s of strokes as Obj[]) {
    if (typeof s !== 'object' || s === null || Object.keys(s).sort().join() !== 'pressure,start,t,x,y') return 'stroke keys';
    if (!finite(s['start'], 0, c.maxStartMs)) return 'start';
    const limits: Record<string, [number, number]> = { x: [-c.maxCoordinate, c.maxCoordinate], y: [-c.maxCoordinate, c.maxCoordinate], t: [0, c.maxTimeMs], pressure: [0, 1] };
    let n = -1;
    for (const [name, [lo, hi]] of Object.entries(limits)) {
      const column = s[name];
      if (!Array.isArray(column) || column.length < 1 || column.length > c.maxPointsPerStroke) return `${name} length`;
      if (n >= 0 && column.length !== n) return 'unequal columns';
      n = column.length;
      for (let i = 0; i < column.length; i++) if (!(i in column) || !finite(column[i], lo, hi)) return `${name} value`;
    }
    total += n;
  }
  return total <= c.maxTotalPoints ? null : 'total points';
}

const typed = (fn: () => unknown): { ok: true; value: unknown } | { ok: false; error: Error } => {
  try { return { ok: true, value: fn() }; } catch (error) {
    // The only error the validator may raise is a plain `Error` (a TypeError or RangeError would mean it tripped over its input).
    expect(error, 'a validator error is a plain Error').toBeInstanceOf(Error);
    expect((error as Error).constructor, `${(error as Error).name}: ${(error as Error).message}`).toBe(Error);
    expect(typeof (error as Error).message).toBe('string');
    expect((error as Error).message.length).toBeGreaterThan(0);
    expect((error as Error).message.length).toBeLessThan(200);
    return { ok: false, error: error as Error };
  }
};

const protoSnapshot = (): string => [Object.prototype, Array.prototype, Function.prototype].map((p) => Object.getOwnPropertyNames(p).sort().join(',')).join('|');

describe(`recognizeInk validator fuzz (seed 0x${SEED.toString(16)}, ${CASES} mutated requests)`, () => {
  it(`seed 0x${SEED.toString(16)}: a rebuilt plain request that meets every documented limit, or a plain Error; Object.prototype is never touched`, () => {
    const r = prng(SEED);
    const before = protoSnapshot();
    let accepted = 0;
    let rejected = 0;
    for (let i = 0; i < CASES; i++) {
      const params = valid();
      const rounds = i % 8 === 0 ? 0 : 1 + Math.floor(r() * 3);
      for (let k = 0; k < rounds; k++) mutateOnce(r, params);
      const result = typed(() => validateSysCall('recognizeInk', params));
      if (result.ok) {
        accepted++;
        const out = result.value as { method: string; params: unknown };
        expect(out.method).toBe('recognizeInk');
        expect(oracle(out.params), `accepted what the documented limits refuse: ${JSON.stringify(params).slice(0, 200)}`).toBeNull();
        // Rebuilt from validated values: nothing of the caller's objects or arrays is returned.
        const given = (params['strokes'] as Obj[]);
        const got = (out.params as { strokes: Obj[] }).strokes;
        got.forEach((s, index) => {
          expect(s).not.toBe(given[index]);
          for (const name of ['x', 'y', 't', 'pressure']) expect(s[name]).not.toBe(given[index]![name]);
          expect(Object.getPrototypeOf(s)).toBe(Object.prototype);
          for (const name of ['x', 'y', 't', 'pressure']) expect(Array.isArray(s[name])).toBe(true);
        });
      } else {
        rejected++;
      }
      expect(({} as Obj).polluted).toBeUndefined();
    }
    expect(protoSnapshot()).toBe(before);
    expect(accepted).toBeGreaterThanOrEqual(CASES / 8 - 5);
    expect(rejected).toBeGreaterThan(CASES / 3);
  });

  it('a path, a file, an image or a language is never accepted, at the top level or inside a stroke; the renderer sends strokes only', () => {
    const keys = ['path', 'filePath', 'file', 'uri', 'url', 'image', 'png', 'isf', 'cwd', 'language', 'lang', 'locale', 'engine', 'recognizer', 'timeout', 'hwnd', 'args', 'command', '__proto__x', 'constructor', 'prototype', 'toString'];
    for (const key of keys) {
      for (const value of ['C:\\Users\\x\\ink.isf', '\\\\server\\share\\a.png', '../../etc/passwd', 'en-US', 'fr', 1, true, null, {}, []]) {
        expect(typed(() => validateSysCall('recognizeInk', { ...valid(), [key]: value })).ok, `top ${key}`).toBe(false);
        expect(typed(() => validateSysCall('recognizeInk', { strokes: [stroke(3, { [key]: value })] })).ok, `stroke ${key}`).toBe(false);
      }
    }
    for (const bare of ['C:\\Users\\x\\ink.isf', '\\\\?\\C:\\x', '/etc/passwd', 'strokes']) {
      expect(typed(() => validateSysCall('recognizeInk', bare)).ok).toBe(false);
      expect(typed(() => validateSysCall('recognizeInk', { strokes: bare })).ok).toBe(false);
      expect(typed(() => validateSysCall('recognizeInk', { strokes: [bare] })).ok).toBe(false);
    }
  });

  it('prototype-pollution keys in the parameters, a stroke or a column are refused and change nothing', () => {
    const before = protoSnapshot();
    const evil = '{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}}}';
    const forms = [
      polluted(),
      JSON.parse(`{"strokes":[],"__proto__":{"polluted":true}}`) as unknown,
      JSON.parse(`{"strokes":[{"start":0,"x":[1],"y":[1],"t":[0],"pressure":[1],"__proto__":{"polluted":true}}]}`) as unknown,
      JSON.parse(`{"strokes":[{"start":0,"x":[1],"y":[1],"t":[0],"pressure":[1],"constructor":${evil}}]}`) as unknown,
      JSON.parse(`{"strokes":[{"__proto__":{"polluted":true},"start":0,"x":[1],"y":[1],"t":[0],"pressure":[1]}]}`) as unknown,
      JSON.parse(`{"strokes":[{"start":0,"x":[1],"y":[1],"t":[0],"pressure":[1]}],"constructor":{"prototype":{"polluted":true}}}`) as unknown,
    ];
    for (const form of forms) expect(typed(() => validateSysCall('recognizeInk', form)).ok).toBe(false);
    // A pollution key as the stroke's own prototype is not an own key and stays inert: the stroke is a plain object only when its prototype is Object.prototype (or null).
    const inherited = Object.create({ polluted: true }) as Obj;
    Object.assign(inherited, stroke(2));
    expect(typed(() => validateSysCall('recognizeInk', { strokes: [inherited] })).ok).toBe(false);
    expect(protoSnapshot()).toBe(before);
    expect(({} as Obj).polluted).toBeUndefined();
  });

  it('accepts exactly at each documented limit', () => {
    const c = INK_RECOGNIZE_LIMITS;
    const accepts = (params: unknown, label: string): void => { expect(typed(() => validateSysCall('recognizeInk', params)).ok, label).toBe(true); };
    const refuses = (params: unknown, label: string): void => { expect(typed(() => validateSysCall('recognizeInk', params)).ok, label).toBe(false); };
    accepts({ strokes: [] }, 'availability probe');
    accepts({ strokes: Array.from({ length: c.maxStrokes }, (_, i) => stroke(1, { start: i })) }, `${c.maxStrokes} strokes`);
    refuses({ strokes: Array.from({ length: c.maxStrokes + 1 }, () => stroke(1)) }, `${c.maxStrokes + 1} strokes`);
    accepts({ strokes: [stroke(c.maxPointsPerStroke)] }, `${c.maxPointsPerStroke} points`);
    refuses({ strokes: [stroke(c.maxPointsPerStroke + 1)] }, `${c.maxPointsPerStroke + 1} points`);
    const full = Math.floor(c.maxTotalPoints / c.maxPointsPerStroke);
    const strokes = Array.from({ length: full }, () => stroke(c.maxPointsPerStroke));
    const rest = c.maxTotalPoints - full * c.maxPointsPerStroke;
    accepts({ strokes: [...strokes, ...(rest > 0 ? [stroke(rest)] : [])] }, 'total points at the limit');
    refuses({ strokes: [...strokes, stroke(rest + 1)] }, 'total points one past the limit');
    accepts({ strokes: [stroke(2, { start: 0, x: [-c.maxCoordinate, c.maxCoordinate], y: [c.maxCoordinate, -c.maxCoordinate], t: [0, c.maxTimeMs], pressure: [0, 1] })] }, 'every range at its edge');
    accepts({ strokes: [stroke(1, { start: c.maxStartMs })] }, 'start at the limit');
    for (const over of [{ start: c.maxStartMs + 1 }, { start: -1 }, { x: [c.maxCoordinate + 1] }, { y: [-c.maxCoordinate - 1] }, { t: [c.maxTimeMs + 1] }, { t: [-1] }, { pressure: [1.0000001] }, { pressure: [-0.0000001] }, { x: [NaN] }, { y: [Infinity] }, { t: [-Infinity] }, { pressure: [NaN] }]) {
      refuses({ strokes: [stroke(1, over)] }, JSON.stringify(over));
    }
    for (const name of ['x', 'y', 't', 'pressure']) {
      refuses({ strokes: [stroke(5, { [name]: col(4, () => 0) })] }, `${name} one short`);
      refuses({ strokes: [stroke(5, { [name]: col(6, () => 0) })] }, `${name} one long`);
      refuses({ strokes: [stroke(5, { [name]: [] })] }, `${name} empty`);
    }
  });

  it('a hostile length is refused at once and allocates nothing proportional to it', () => {
    const started = performance.now();
    const hugeSparse = new Array<number>(2 ** 32 - 1);
    const lengthOnly = Object.assign(Object.create(Array.prototype) as number[], { length: 2 ** 31 });
    const cases: unknown[] = [
      { strokes: new Array<unknown>(2 ** 32 - 1) },
      { strokes: [stroke(1, { x: hugeSparse })] },
      { strokes: [stroke(1, { y: hugeSparse, x: [1] })] },
      { strokes: [stroke(1, { t: lengthOnly })] },
      { strokes: [stroke(1, { pressure: new Array<number>(INK_RECOGNIZE_LIMITS.maxPointsPerStroke + 1) })] },
      { strokes: new Array<unknown>(INK_RECOGNIZE_LIMITS.maxStrokes) },
      { strokes: Array.from({ length: 50 }, () => stroke(INK_RECOGNIZE_LIMITS.maxPointsPerStroke)) },
    ];
    for (const params of cases) expect(typed(() => validateSysCall('recognizeInk', params)).ok).toBe(false);
    expect(performance.now() - started, 'every hostile request is refused quickly').toBeLessThan(1500);
  });

  it('the method name itself cannot be bent: look-alikes, prototype names and case variants are unknown methods', () => {
    expect(SYS_READ_METHODS).toContain('recognizeInk');
    for (const method of ['recognizeink', 'RecognizeInk', 'recognizeInk ', ' recognizeInk', 'recognize.ink', 'recognizeInk\u0000', '__proto__', 'constructor', 'recognizeInk,proc.dump', ['recognizeInk'], { toString: () => 'recognizeInk' }]) {
      expect(typed(() => validateSysCall(method, { strokes: [] })).ok, String(method)).toBe(false);
    }
  });
});
