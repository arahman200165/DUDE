/** Loader for the google/ink C++ stroke core compiled to WASM (wasm-build/). Returns the same outline form as the TS port. */
import { createRequire } from 'node:module';
import type { Stroke } from './types.ts';
import type { Vec } from './pen-sim.ts';

export interface WasmInk {
  tessellate(s: Stroke): { outlines: Vec[][]; vertexCount: number; triangleCount: number } | null;
  wasmBytes: number;
}

const BRUSH_KIND: Record<string, number> = { marker: 0, 'pressure-pen': 1, highlighter: 2 };

export function parseColor(color: string): { r: number; g: number; b: number; a: number } {
  if (color === 'auto') return { r: 0, g: 0, b: 0, a: 1 }; // theme foreground; black on the white test background
  const h = color.replace('#', '');
  const v = (i: number) => parseInt(h.slice(i, i + 2), 16) / 255;
  return { r: v(0), g: v(2), b: v(4), a: h.length >= 8 ? v(6) : 1 };
}

export async function loadWasmInk(dir: string, unitCm = 2.54 / 96): Promise<WasmInk> {
  const require = createRequire(import.meta.url);
  const createInk = require(`${dir}/ink_wasm.cjs`) as (o?: unknown) => Promise<any>;
  const { statSync } = await import('node:fs');
  const M = await createInk();
  let inPtr = 0;
  let inCap = 0;
  return {
    wasmBytes: statSync(`${dir}/ink_wasm.wasm`).size,
    tessellate(s) {
      const n = s.points.length;
      if (n < 1) return null;
      if (n * 6 > inCap) {
        if (inPtr) M._free(inPtr);
        inCap = n * 6 * 2;
        inPtr = M._malloc(inCap * 4);
      }
      let o = inPtr >> 2;
      let lastT = -1;
      for (const p of s.points) {
        const t = Math.max(p.t, lastT + 1); // strictly increasing times (ink requires non-decreasing; 1 ms nudge only for duplicates)
        lastT = t;
        const f = M.HEAPF32;
        f[o++] = p.x;
        f[o++] = p.y;
        f[o++] = t / 1000;
        f[o++] = p.pressure;
        f[o++] = p.tilt;
        f[o++] = p.orientation;
      }
      const c = parseColor(s.color);
      const len = M._ink_run(BRUSH_KIND[s.brush]!, s.size, Math.min(0.1, s.size * 0.25), c.r, c.g, c.b, c.a, unitCm, inPtr, n);
      if (len < 0) return null;
      const buf = new Float32Array(M.HEAPF32.buffer, M._ink_buf(), len);
      const nv = buf[0]!;
      const nt = buf[1]!;
      const vBase = 2;
      const oBase = 2 + nv * 2 + nt * 3;
      const outlines: Vec[][] = [];
      let q = oBase + 1;
      const no = buf[oBase]!;
      for (let k = 0; k < no; k++) {
        const l = buf[q++]!;
        const poly: Vec[] = [];
        for (let i = 0; i < l; i++) {
          const idx = buf[q++]!;
          poly.push([buf[vBase + idx * 2]!, buf[vBase + idx * 2 + 1]!]);
        }
        outlines.push(poly);
      }
      return { outlines, vertexCount: nv, triangleCount: nt };
    },
  };
}
