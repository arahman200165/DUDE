'use strict';
// Tiny stand-in for apps/hub/src/main.ts + worker-mode.ts: the same `--internal-worker <kind>` contract, bundled with esbuild exactly as
// scripts/build-hub.mjs does (platform node, format cjs, target node24). Kinds: tess (OCR worker), render (pdf.js page render), info.
const path = require('node:path');
const fs = require('node:fs');
const { createRequire } = require('node:module');
let sea = null; try { sea = require('node:sea'); } catch {}
const isSea = !!sea && sea.isSea();
const exeDir = path.dirname(isSea ? process.execPath : (process.env.SPIKE_BUNDLE_DIR ? path.join(process.env.SPIKE_BUNDLE_DIR, 'x') : process.argv[1]));

// Traineddata: SPIKE_MODEL_MODE=embedded (esbuild binary loader, in the bundle), asset (SEA asset), file (next to the executable).
function loadModel(name) {
  const mode = process.env.SPIKE_MODEL_MODE || 'embedded';
  if (mode === 'asset') return new Uint8Array(sea.getRawAsset(`${name}/eng.traineddata`));
  if (mode === 'file') return fs.readFileSync(path.join(exeDir, 'models', name, 'eng.traineddata'));
  return EMBEDDED[name]();
}
const EMBEDDED = { fast: () => require('../data/fast/eng.traineddata') };

// The native canvas cannot be bundled: it is a side folder next to the executable, loaded by absolute path.
function nativeCanvas() { return createRequire(path.join(process.env.SPIKE_NATIVE_DIR || path.join(exeDir, 'native'), 'x.js'))('@napi-rs/canvas'); }

const argv = process.argv.slice(isSea ? 1 : 2);
const i = argv.indexOf('--internal-worker'); const kind = i >= 0 ? argv[i + 1] : 'info';
if (kind === 'tess') {
  globalThis.__TESS_LOAD_MODEL__ = loadModel;
  require('./tess-worker.cjs');
} else if (kind === 'render') {
  const canvas = nativeCanvas();
  globalThis.DOMMatrix ??= canvas.DOMMatrix; globalThis.Path2D ??= canvas.Path2D; globalThis.ImageData ??= canvas.ImageData;
  globalThis.__NATIVE_CANVAS__ = canvas;
  const { load, renderPage } = require('../pdf/render-page.cjs');
  require('node:readline').createInterface({ input: process.stdin }).on('line', async (line) => {
    const m = JSON.parse(line);
    try {
      const { doc } = await load(fs.readFileSync(m.pdf)); const r = await renderPage(doc, m.page || 1, { dpi: m.dpi || 300, format: 'png' }); fs.writeFileSync(m.out, r.buf);
      process.stdout.write(JSON.stringify({ id: m.id, ok: true, px: `${r.width}x${r.height}`, renderMs: r.renderMs, peakRssMB: process.resourceUsage().maxRSS / 1024 }) + '\n');
    } catch (e) { process.stdout.write(JSON.stringify({ id: m.id, ok: false, error: String(e && e.stack || e).slice(0, 400) }) + '\n'); }
  }).on('close', () => process.exit(0));
} else {
  console.log(JSON.stringify({ isSea, node: process.version, platform: process.platform, arch: process.arch, exeDir }));
}
