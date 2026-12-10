'use strict';
// Worker shaped like the Hub job worker: started per job with an allowlisted environment and a scratch cwd, speaks one JSON
// object per line over stdio, exits when stdin closes.
//   in : {id, op:'ocr', path, model:'fast'|'best', wasmMaxMB?}     out: {id, ok, text, conf, ms, ...memory}
const fs = require('node:fs');
const readline = require('node:readline');
const v8 = require('node:v8');
const path = require('node:path');
const { createEngine } = require('./tess-engine.cjs');
const DATA = process.env.TESS_DATA_DIR || path.resolve(__dirname, '..', 'data');
// `loadModel(name)` returns the traineddata bytes; the bundle entry replaces it with an embedded asset.
const loadModel = globalThis.__TESS_LOAD_MODEL__ || ((name) => fs.readFileSync(path.join(DATA, name, 'eng.traineddata')));
let engine = null, engineModel = null;
const mb = (n) => +(n / 1048576).toFixed(1);
const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const rl = readline.createInterface({ input: process.stdin });
let chain = Promise.resolve();
rl.on('line', (line) => { chain = chain.then(() => handle(line)); });
rl.on('close', () => process.exit(0));
async function handle(line) {
  let m; try { m = JSON.parse(line); } catch { return send({ ok: false, error: 'bad json' }); }
  try {
    const t0 = process.hrtime.bigint();
    if (!engine || engineModel !== m.model) {
      if (m.wasmMaxMB) v8.setFlagsFromString(`--wasm-max-mem-pages=${Math.floor(m.wasmMaxMB * 16)}`); // 64 KiB pages
      engine = await createEngine({ traineddata: loadModel(m.model) }); engineModel = m.model;
    }
    const t1 = process.hrtime.bigint();
    const r = engine.recognize(fs.readFileSync(m.path));
    const t2 = process.hrtime.bigint();
    const mu = process.memoryUsage();
    send({ id: m.id, ok: true, text: r.text, conf: r.conf, words: r.words, lowConfWords: r.lowConfWords, core: engine.core,
      loadMs: Number(t1 - t0) / 1e6, recognizeMs: Number(t2 - t1) / 1e6,
      rssMB: mb(mu.rss), peakRssMB: mb(process.resourceUsage().maxRSS * 1024), heapUsedMB: mb(mu.heapUsed) });
  } catch (e) { send({ id: m.id, ok: false, error: String(e && e.message || e).slice(0, 300) }); }
}
