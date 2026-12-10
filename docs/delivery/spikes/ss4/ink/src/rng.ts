/** Seeded PRNG (mulberry32) plus gaussian and smooth-noise helpers. Deterministic fixtures. */
export class Rng {
  private s: number;
  constructor(seed: number) {
    this.s = seed >>> 0;
  }
  next(): number {
    this.s = (this.s + 0x6d2b79f5) >>> 0;
    let t = this.s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  range(a: number, b: number): number {
    return a + (b - a) * this.next();
  }
  int(a: number, b: number): number {
    return Math.floor(this.range(a, b + 1));
  }
  gauss(): number {
    const u = Math.max(this.next(), 1e-12);
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * this.next());
  }
  pick<T>(arr: readonly T[]): T {
    return arr[Math.floor(this.next() * arr.length)]!;
  }
  fork(salt: number): Rng {
    return new Rng((this.s ^ Math.imul(salt + 1, 0x9e3779b1)) >>> 0);
  }
}

/** Smooth 1-D value noise: random knots every `period` samples, cosine-interpolated. */
export function smoothNoise(rng: Rng, n: number, period: number): Float64Array {
  const out = new Float64Array(n);
  const knots = Math.ceil(n / period) + 2;
  const k = new Float64Array(knots);
  for (let i = 0; i < knots; i++) k[i] = rng.gauss();
  for (let i = 0; i < n; i++) {
    const f = i / period;
    const i0 = Math.floor(f);
    const u = f - i0;
    const w = (1 - Math.cos(Math.PI * u)) / 2;
    out[i] = k[i0]! * (1 - w) + k[i0 + 1]! * w;
  }
  return out;
}
