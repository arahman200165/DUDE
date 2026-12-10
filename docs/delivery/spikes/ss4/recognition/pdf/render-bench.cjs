// node pdf/render-bench.cjs <pdf> [dpi] [format]  -> one JSON line per page with timing and memory (run it as a child: RSS peak is per process)
const fs = require('fs'); const { load, renderPage } = require('./render-page.cjs');
(async () => {
  const [, , file, dpi = '300', fmt = 'png'] = process.argv;
  const t0 = Date.now(); const { doc, task } = await load(fs.readFileSync(file)); const openMs = Date.now() - t0;
  for (let n = 1; n <= doc.numPages; n++) {
    const r = await renderPage(doc, n, { dpi: +dpi, format: fmt });
    if (process.env.SAVE) fs.writeFileSync(`${process.env.SAVE}-p${n}.${fmt === 'jpeg' ? 'jpg' : 'png'}`, r.buf);
    const mu = process.memoryUsage();
    console.log(JSON.stringify({ file, page: n, openMs, px: `${r.width}x${r.height}`, mp: +(r.width * r.height / 1e6).toFixed(1), capped: r.capped, effectiveDpi: r.effectiveDpi, renderMs: +r.renderMs.toFixed(0), encodeMs: +r.encodeMs.toFixed(0), outKB: Math.round(r.buf.length / 1024), peakRssMB: +(process.resourceUsage().maxRSS / 1024).toFixed(0), rssMB: +(mu.rss / 1048576).toFixed(0), heapMB: +(mu.heapUsed / 1048576).toFixed(0) }));
  }
  await task.destroy();
})().catch(e => { console.log('ERR', e.stack); process.exit(1); });
