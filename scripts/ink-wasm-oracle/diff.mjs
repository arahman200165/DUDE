// Visual diff of the TypeScript brush port (packages/savesphere-ink/dist) against the google/ink C++ stroke core compiled to WASM.
// A script, not part of `npm test`: it needs the WASM build (run-docker.sh) and three raster libraries (see README.md).
//
//   node scripts/ink-wasm-oracle/diff.mjs [--wasm DIR] [--modules DIR] [--out DIR] [--strokes FILE] [--scale N] [--ablation]
//
//   --wasm     directory holding ink_wasm.cjs and ink_wasm.wasm      (default scripts/ink-wasm-oracle/.work/out)
//   --modules  directory whose node_modules has @resvg/resvg-js, pixelmatch and pngjs   (default scripts/ink-wasm-oracle/.work)
//   --out      where the PNGs and summary.json go                     (default scripts/ink-wasm-oracle/.work/diff)
//   --strokes  a JSON array of {brush, size, color, points: [{x, y, t, pressure, tilt, orientation}]}; default is a seeded synthetic set
//   --ablation also run with the lateral-acceleration sign flipped, to show the diff is sensitive (expected to FAIL)
//
// Pass bar (PD-220): mismatched pixels at most 5 % of ink pixels and ink-mass difference at most 5 %, pixelmatch threshold 0.1.
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const here = import.meta.dirname;
const repo = path.resolve(here, '../..');
const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
};
const wasmDir = path.resolve(arg('--wasm', path.join(here, '.work/out')));
const modulesDir = path.resolve(arg('--modules', path.join(here, '.work')));
const outDir = path.resolve(arg('--out', path.join(here, '.work/diff')));
const scale = Number(arg('--scale', '1'));
const LIMIT = { ratio: 0.05, coverageDelta: 0.05 };
const UNIT_CM = 2.54 / 96;

const req = createRequire(path.join(modulesDir, 'noop.js'));
function need(name) {
  try {
    return req(name);
  } catch {
    console.error(`Missing ${name}. Run: npm install --prefix ${path.relative(process.cwd(), modulesDir) || '.'} @resvg/resvg-js pixelmatch pngjs`);
    process.exit(2);
  }
}
const { Resvg } = need('@resvg/resvg-js');
const { PNG } = need('pngjs');
const pixelmatchModule = need('pixelmatch');
const pixelmatch = pixelmatchModule.default ?? pixelmatchModule;
for (const f of ['ink_wasm.cjs', 'ink_wasm.wasm']) {
  if (!existsSync(path.join(wasmDir, f))) {
    console.error(`Missing ${path.join(wasmDir, f)}. Run: sh scripts/ink-wasm-oracle/run-docker.sh`);
    process.exit(2);
  }
}
const distIndex = path.join(repo, 'packages/savesphere-ink/dist/index.js');
if (!existsSync(distIndex)) {
  console.error('Missing packages/savesphere-ink/dist. Run: npm run build:packages');
  process.exit(2);
}
const ink = await import(pathToFileURL(distIndex).href);

// ---- strokes ----
function mulberry32(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), s | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function syntheticSet(seed, count, brush, size, color, pressureBase) {
  const rnd = mulberry32(seed);
  const strokes = [];
  for (let i = 0; i < count; i++) {
    if (brush === 'highlighter') {
      // a highlighter swipe: a long, nearly straight sweep with a gentle wave, as over a line of text
      const x0 = 40 + rnd() * 300;
      const y0 = 40 + rnd() * 500;
      const len = 120 + rnd() * 320;
      const n = Math.round(len / 1.4);
      const points = [];
      for (let k = 0; k < n; k++) {
        const u = k / (n - 1);
        points.push({ x: Math.round((x0 + len * u) * 1000) / 1000, y: Math.round((y0 + 6 * Math.sin(u * 7 + i) + 18 * u * (rnd() * 0.02)) * 1000) / 1000, t: Math.round(k * 4.17), pressure: pressureBase, tilt: 0.7, orientation: 3.9 });
      }
      strokes.push({ id: `${brush}-${i}`, brush, size, color, points });
      continue;
    }
    const cx = 60 + rnd() * 680;
    const cy = 60 + rnd() * 480;
    const rx = 15 + rnd() * 90;
    const ry = 10 + rnd() * 60;
    const turns = 0.4 + rnd() * 1.3;
    const phase = rnd() * Math.PI * 2;
    const n = 40 + Math.floor(rnd() * 120);
    const points = [];
    for (let k = 0; k < n; k++) {
      const u = k / (n - 1);
      const a = phase + u * turns * Math.PI * 2;
      const ease = Math.sin(Math.PI * Math.min(1, u * 1.2));
      points.push({
        x: Math.round((cx + rx * Math.cos(a) * (1 + 0.15 * Math.sin(5 * a))) * 1000) / 1000,
        y: Math.round((cy + ry * Math.sin(a * 1.3)) * 1000) / 1000,
        t: Math.round(k * (4.17 + rnd() * 0.1)),
        pressure: Math.min(1, Math.max(0.05, pressureBase * (0.3 + 0.7 * ease) * (1 + 0.1 * Math.sin(u * 17)))),
        tilt: 0.7 + 0.05 * Math.sin(u * 3),
        orientation: 3.9 + 0.1 * Math.sin(u * 5),
      });
    }
    strokes.push({ id: `${brush}-${i}`, brush, size, color, points });
  }
  return strokes;
}
const strokesFile = arg('--strokes');
const sets = strokesFile
  ? { custom: JSON.parse(readFileSync(strokesFile, 'utf8')) }
  : {
      'pressure-pen': syntheticSet(1, 90, 'pressure-pen', 2.4, 'auto', 0.9),
      marker: syntheticSet(2, 60, 'marker', 3, '#d32f2f', 0.5),
      highlighter: syntheticSet(3, 14, 'highlighter', 16, '#ffe60066', 0.5),
    };

// ---- WASM tessellation ----
const M = await req(path.join(wasmDir, 'ink_wasm.cjs'))();
const KIND = { marker: 0, 'pressure-pen': 1, highlighter: 2 };
function wasmTessellate(s) {
  const n = s.points.length;
  const ptr = M._malloc(n * 6 * 4);
  const f = M.HEAPF32;
  let o = ptr >> 2;
  let lastT = -1;
  for (const p of s.points) {
    const t = Math.max(p.t, lastT + 1);
    lastT = t;
    f[o++] = p.x; f[o++] = p.y; f[o++] = t / 1000; f[o++] = p.pressure; f[o++] = p.tilt; f[o++] = p.orientation;
  }
  const c = ink.parseInkColor(s.color);
  const len = M._ink_run(KIND[s.brush], s.size, Math.min(0.1, s.size * 0.25), c.r / 255, c.g / 255, c.b / 255, c.a, UNIT_CM, ptr, n);
  M._free(ptr);
  if (len < 0) return [];
  const buf = new Float32Array(M.HEAPF32.buffer, M._ink_buf(), len);
  const nv = buf[0];
  const nt = buf[1];
  const oBase = 2 + nv * 2 + nt * 3;
  const outlines = [];
  let q = oBase + 1;
  for (let k = 0, no = buf[oBase]; k < no; k++) {
    const l = buf[q++];
    const poly = [];
    for (let i = 0; i < l; i++) {
      const idx = buf[q++];
      poly.push([buf[2 + idx * 2], buf[2 + idx * 2 + 1]]);
    }
    outlines.push(poly);
  }
  return outlines;
}

// ---- rasterise both with the same SVG assembly ----
function svgOf(strokes, outlinesOf, W, H) {
  const parts = [`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"><rect width="${W}" height="${H}" fill="#ffffff"/>`];
  for (const s of strokes) {
    const d = ink.outlinesToPathData(outlinesOf(s));
    if (!d) continue;
    const c = ink.parseInkColor(s.color);
    parts.push(`<path d="${d}" fill="${ink.toHex6(c)}"${c.a < 1 ? ` fill-opacity="${c.a}"` : ''} fill-rule="nonzero"/>`);
  }
  parts.push('</svg>');
  return parts.join('\n');
}
const png = (svg, W) => new Resvg(svg, { fitTo: { mode: 'width', value: Math.round(W * scale) }, background: '#ffffff' }).render().asPng();
const darkness = (img) => {
  let s = 0;
  for (let i = 0; i < img.data.length; i += 4) s += ((765 - img.data[i] - img.data[i + 1] - img.data[i + 2]) / 765) * (img.data[i + 3] / 255);
  return s;
};
function compare(a, b) {
  const diff = new PNG({ width: a.width, height: a.height });
  const mismatched = pixelmatch(a.data, b.data, diff.data, a.width, a.height, { threshold: 0.1, includeAA: false });
  let union = 0;
  for (let i = 0; i < a.data.length; i += 4) if (a.data[i] < 250 || b.data[i] < 250 || a.data[i + 1] < 250 || b.data[i + 1] < 250) union++;
  const ratio = mismatched / Math.max(1, union);
  const coverageDelta = Math.abs(darkness(a) - darkness(b)) / Math.max(1e-9, darkness(b));
  return { mismatched, inkUnion: union, ratio: +ratio.toFixed(4), coverageDelta: +coverageDelta.toFixed(4), pass: ratio <= LIMIT.ratio && coverageDelta <= LIMIT.coverageDelta, diff };
}

mkdirSync(outDir, { recursive: true });
const W = 800;
const H = 600;
const variants = [['ts-vs-wasm', {}]];
if (process.argv.includes('--ablation')) variants.push(['ablation-accel-flipped', { accelSign: -1 }]);
const rows = [];
for (const [name, strokes] of Object.entries(sets)) {
  const wasmSvg = svgOf(strokes, wasmTessellate, W, H);
  const wasmPng = png(wasmSvg, W);
  writeFileSync(path.join(outDir, `${name}-wasm.png`), wasmPng);
  for (const [label, opt] of variants) {
    const tsPng = png(svgOf(strokes, (s) => ink.tessellateStroke(s, opt).outlines, W, H), W);
    writeFileSync(path.join(outDir, `${name}-${label === 'ts-vs-wasm' ? 'ts' : 'ts-ablation'}.png`), tsPng);
    const r = compare(PNG.sync.read(Buffer.from(tsPng)), PNG.sync.read(Buffer.from(wasmPng)));
    writeFileSync(path.join(outDir, `${name}-${label}-diff.png`), PNG.sync.write(r.diff));
    delete r.diff;
    rows.push({ set: name, label, strokes: strokes.length, ...r });
  }
}
writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(rows, null, 1));
for (const r of rows) console.log(r.label.padEnd(24), r.set.padEnd(13), `ratio ${r.ratio}  coverageDelta ${r.coverageDelta}  ${r.pass ? 'PASS' : 'FAIL'}`);
const failed = rows.filter((r) => r.label === 'ts-vs-wasm' && !r.pass);
if (failed.length) {
  console.error(`${failed.length} set(s) over the 5 % bar`);
  process.exit(1);
}
