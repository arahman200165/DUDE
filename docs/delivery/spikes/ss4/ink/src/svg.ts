/** SVG assembly shared by the TS port and the WASM tessellator, plus a resvg rasteriser. */
import { Resvg } from '@resvg/resvg-js';
import type { Vec } from './pen-sim.ts';
import { parseColor } from './wasm-ink.ts';

export interface DrawnStroke {
  outlines: Vec[][];
  color: string;
  tool: string;
  transform?: [number, number, number, number, number, number];
}

const r2 = (v: number) => Math.round(v * 100) / 100;

export function pathData(outlines: Vec[][]): string {
  let d = '';
  for (const poly of outlines) {
    if (poly.length < 3) continue;
    d += `M${r2(poly[0]![0])} ${r2(poly[0]![1])}`;
    for (let i = 1; i < poly.length; i++) d += `L${r2(poly[i]![0])} ${r2(poly[i]![1])}`;
    d += 'Z';
  }
  return d;
}

export function buildSvg(strokes: DrawnStroke[], width: number, height: number, background = '#ffffff'): string {
  const out: string[] = [`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`, `<rect width="${width}" height="${height}" fill="${background}"/>`];
  for (const s of strokes) {
    const d = pathData(s.outlines);
    if (!d) continue;
    const c = parseColor(s.color);
    const hex = '#' + [c.r, c.g, c.b].map((v) => Math.round(v * 255).toString(16).padStart(2, '0')).join('');
    const op = c.a < 1 ? ` fill-opacity="${r2(c.a)}"` : '';
    const tf = s.transform ? ` transform="matrix(${s.transform.join(' ')})"` : '';
    out.push(`<path d="${d}" fill="${hex}"${op} fill-rule="nonzero"${tf}/>`);
  }
  out.push('</svg>');
  return out.join('\n');
}

export function rasterise(svg: string, width: number, scale = 1): Uint8Array {
  const r = new Resvg(svg, { fitTo: { mode: 'width', value: Math.round(width * scale) }, background: '#ffffff' });
  return r.render().asPng();
}
