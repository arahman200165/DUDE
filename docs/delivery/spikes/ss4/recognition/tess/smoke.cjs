const { createEngine } = require('./tess-engine.cjs'); const fs = require('fs');
(async () => {
  const e = await createEngine({ traineddata: process.argv[2] });
  const t = process.hrtime.bigint();
  const r = e.recognize(fs.readFileSync(process.argv[3]));
  console.log(e.core, e.coreMs.toFixed(0), e.initMs.toFixed(0), Number(process.hrtime.bigint() - t) / 1e6, r.conf, JSON.stringify(r.text.slice(0, 200)), process.resourceUsage().maxRSS / 1024);
})();
