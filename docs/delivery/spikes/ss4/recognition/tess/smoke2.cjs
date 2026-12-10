const { createEngine } = require('./tess-engine.cjs'); const fs = require('fs');
(async () => {
  for (const variant of ['relaxedsimd-lstm','simd-lstm','lstm']) for (const m of ['fast','best']) {
    try { const e = await createEngine({ traineddata: `data/${m}/eng.traineddata`, variant }); const t = Date.now(); const r = e.recognize(fs.readFileSync('corpus/printed/printed-arial-11pt.png')); console.log(variant, m, 'OK', Date.now()-t, 'ms conf', r.conf); } catch (e) { console.log(variant, m, 'FAIL', String(e.message||e).slice(0,100)); }
  }
})();
