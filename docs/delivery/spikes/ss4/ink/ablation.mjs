// Port-fidelity ablation: how much does each ported behaviour matter, measured against the WASM reference on the heavy-hand fixture?
// Variants: full port, accel sign flipped, no pressure multiplier, no behaviours at all (constant width).
import { writeFileSync } from 'node:fs';
import { PNG } from 'pngjs';
import pixelmatch from 'pixelmatch';
import { loadFixture } from './src/fixture.ts';
import { loadWasmInk } from './src/wasm-ink.ts';
import * as B from './src/brush-ts.ts';
import { buildSvg, rasterise } from './src/svg.ts';

const wasm = await loadWasmInk(process.cwd() + '/out/wasm');
const res = {};
for (const name of ['heavy-hand', 'dense-page']) {
  const { fx, strokes } = loadFixture(name);
  const ref = PNG.sync.read(Buffer.from(rasterise(buildSvg(strokes.map((s) => ({ outlines: wasm.tessellate(s).outlines, color: s.color, tool: s.tool })), fx.width, fx.height), fx.width)));
  const dark = (img) => { let s = 0; for (let i = 0; i < img.data.length; i += 4) s += (765 - img.data[i] - img.data[i + 1] - img.data[i + 2]) / 765; return s; };
  const variants = {
    'full port': (s) => B.tessellateTs(s),
    'accel sign flipped': (s) => B.tessellateTs(s, { accelSign: -1 }),
    'constant width (marker)': (s) => B.tessellateTs({ ...s, brush: 'marker' }),
  };
  for (const [v, f] of Object.entries(variants)) {
    const img = PNG.sync.read(Buffer.from(rasterise(buildSvg(strokes.map((s) => ({ outlines: f(s).outlines, color: s.color, tool: s.tool })), fx.width, fx.height), fx.width)));
    const diff = new PNG({ width: img.width, height: img.height });
    const mm = pixelmatch(img.data, ref.data, diff.data, img.width, img.height, { threshold: 0.1, includeAA: false });
    let union = 0;
    for (let i = 0; i < img.data.length; i += 4) if (img.data[i] < 250 || ref.data[i] < 250) union++;
    res[`${name} / ${v}`] = { mismatchRatio: +(mm / union).toFixed(4), coverageDelta: +(Math.abs(dark(img) - dark(ref)) / dark(ref)).toFixed(4) };
    console.log(`${name} / ${v}`.padEnd(46), JSON.stringify(res[`${name} / ${v}`]));
  }
}
writeFileSync('out/ablation.json', JSON.stringify(res, null, 1));
