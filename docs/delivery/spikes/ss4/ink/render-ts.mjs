// Renders every fixture to SVG + PNG with the TypeScript brush port. Usage: node render-ts.mjs [--scale 1] [--wasm]
//   out/ts/<fixture>.svg|png        (TS port)       out/wasm/<fixture>.svg|png  (google/ink C++ core in WASM, with --wasm)
//   out/render-timing.json          tessellation + SVG + raster time per page
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { loadFixture } from './src/fixture.ts';
import { tessellateTs } from './src/brush-ts.ts';
import { buildSvg, rasterise } from './src/svg.ts';

const args = process.argv.slice(2);
const scale = Number(args[args.indexOf('--scale') + 1]) || 1;
const useWasm = args.includes('--wasm');
const engines = [['ts', null]];
if (useWasm) {
  const { loadWasmInk } = await import('./src/wasm-ink.ts');
  engines.push(['wasm', await loadWasmInk(process.cwd() + '/out/wasm')]);
}
const timing = {};
const names = ['dense-page', 'highlighter', 'shapes', 'heavy-hand'];
for (const [engine, wasm] of engines) {
  mkdirSync(`out/${engine}`, { recursive: true });
  for (const name of names) {
    const { fx, strokes } = loadFixture(name);
    const pts = strokes.reduce((a, s) => a + s.points.length, 0);
    const best = { tess: Infinity, svg: Infinity, png: Infinity };
    let svg, png, drawn;
    for (let rep = 0; rep < 3; rep++) { // best of 3 (JIT warm-up)
      let t0 = performance.now();
      drawn = strokes.map((s) => ({ outlines: engine === 'ts' ? tessellateTs(s).outlines : (wasm.tessellate(s)?.outlines ?? []), color: s.color, tool: s.tool }));
      best.tess = Math.min(best.tess, performance.now() - t0);
      t0 = performance.now();
      svg = buildSvg(drawn, fx.width, fx.height);
      best.svg = Math.min(best.svg, performance.now() - t0);
      t0 = performance.now();
      png = rasterise(svg, fx.width, scale);
      best.png = Math.min(best.png, performance.now() - t0);
    }
    writeFileSync(`out/${engine}/${name}.svg`, svg);
    writeFileSync(`out/${engine}/${name}.png`, png);
    timing[`${engine}/${name}`] = { strokes: strokes.length, points: pts, tessellateMs: +best.tess.toFixed(1), svgBuildMs: +best.svg.toFixed(1), rasteriseMs: +best.png.toFixed(1), totalMs: +(best.tess + best.svg + best.png).toFixed(1), svgKB: Math.round(svg.length / 1024), pngKB: Math.round(png.length / 1024), outlineVertices: drawn.reduce((a, d) => a + d.outlines.reduce((b, o) => b + o.length, 0), 0), pngSize: `${Math.round(fx.width * scale)}x${Math.round(fx.height * scale)}` };
    console.log(`${engine}/${name}`, JSON.stringify(timing[`${engine}/${name}`]));
  }
  // heavy note: tessellate all 20 pages (no PNG), render page 0 and page 19
  if (existsSync('fixtures/big-note20.json')) {
    const { fx, strokes } = loadFixture('big-note20');
    let t0 = performance.now();
    const drawn = strokes.map((s) => ({ outlines: engine === 'ts' ? tessellateTs(s).outlines : (wasm.tessellate(s)?.outlines ?? []), color: s.color, tool: s.tool, page: s.page }));
    const tessAll = performance.now() - t0;
    for (const page of [0, 19]) {
      const d = drawn.filter((x) => x.page === page);
      t0 = performance.now();
      const svg = buildSvg(d, fx.width, fx.height);
      const png = rasterise(svg, fx.width, scale);
      if (page === 0) { writeFileSync(`out/${engine}/note20-p0.png`, png); writeFileSync(`out/${engine}/note20-p0.svg`, svg); }
      timing[`${engine}/note20-page${page}`] = { svgPlusRasteriseMs: +(performance.now() - t0).toFixed(1), strokes: d.length };
    }
    timing[`${engine}/note20-tessellate-all-20-pages`] = { strokes: strokes.length, tessellateMs: +tessAll.toFixed(0), perPageMs: +(tessAll / 20).toFixed(0) };
    console.log(`${engine}/note20`, JSON.stringify([timing[`${engine}/note20-tessellate-all-20-pages`], timing[`${engine}/note20-page0`]]));
  }
}
writeFileSync(`out/render-timing${useWasm ? '' : '-ts-only'}.json`, JSON.stringify(timing, null, 1));
