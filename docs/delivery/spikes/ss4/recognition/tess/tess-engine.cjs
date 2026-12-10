'use strict';
// Direct use of tesseract.js-core (no tesseract.js wrapper, no worker_threads): load the WASM core, put the traineddata
// in the emscripten in-memory FS, Init with the LSTM engine, recognise an encoded image (PNG/JPEG/BMP via Leptonica).
// The `.wasm.js` core variants carry the WebAssembly binary inline (base64), so a bundler needs no .wasm side file.
const fs = require('node:fs');

// Which core: 'relaxedsimd-lstm' is what tesseract.js picks on a modern Node; fall back to simd-lstm, then plain lstm.
// Static requires so a bundler (esbuild) can see them; each `.wasm.js` is ~3.9 MB with the WebAssembly binary inline.
const CORES = {
  'simd-lstm': () => require('tesseract.js-core/tesseract-core-simd-lstm.wasm.js'),
  'lstm': () => require('tesseract.js-core/tesseract-core-lstm.wasm.js'),
};
async function loadCore(variant) {
  const names = variant ? [variant] : (process.env.TESS_CORES ? process.env.TESS_CORES.split(',') : ['simd-lstm', 'lstm']);
  let last;
  for (const n of names) { try { return { name: n, Core: CORES[n]() }; } catch (e) { last = e; } }
  throw last;
}

async function createEngine({ traineddata, variant, psm }) {
  const { name, Core } = await loadCore(variant);
  const t0 = process.hrtime.bigint();
  const mod = await Core({ TesseractProgress() {} });
  const coreMs = Number(process.hrtime.bigint() - t0) / 1e6;
  const data = typeof traineddata === 'string' ? fs.readFileSync(traineddata) : traineddata;
  mod.FS.writeFile('./eng.traineddata', data);
  const api = new mod.TessBaseAPI();
  const t1 = process.hrtime.bigint();
  const status = api.Init(null, 'eng', 1 /* OEM LSTM_ONLY */, undefined);
  if (status === -1) throw new Error('tesseract Init failed');
  if (psm !== undefined) api.SetVariable('tessedit_pageseg_mode', String(psm));
  const initMs = Number(process.hrtime.bigint() - t1) / 1e6;
  return {
    core: name, coreMs, initMs,
    recognize(image /* Uint8Array of an encoded image */) {
      mod.FS.writeFile('/input', image);
      const rc = api.SetImageFile(1 /* exif orientation = normal */, 0);
      if (rc === 1) throw new Error('image could not be read');
      api.Recognize(null);
      const text = api.GetUTF8Text();
      const conf = api.MeanTextConf();
      // per-word confidences from the TSV (level 5 rows)
      const tsv = api.GetTSVText();
      let words = 0, low = 0;
      for (const line of tsv.split('\n')) { const c = line.split('\t'); if (c[0] === '5' && c.length >= 12 && c[11].trim()) { words++; if (+c[10] < 60) low++; } }
      try { mod.FS.unlink('/input'); } catch {}
      return { text, conf, words, lowConfWords: low };
    },

    end() { try { api.End(); } catch {} },
  };
}
module.exports = { createEngine };
