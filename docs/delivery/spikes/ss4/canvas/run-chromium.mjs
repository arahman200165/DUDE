// node run-chromium.mjs [--headless] [--throttle 4] [--runs 3] [--only name,name] [--out results/chromium.json]
// Playwright (repo root devDependency) drives out/bench.html in Chromium; CDP supplies CPU throttling and the browser's own process info.
import { createRequire } from 'node:module';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { writeFileSync } from 'node:fs';
import os from 'node:os';
const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(resolve(here, '../../../../../package.json'));
const { chromium } = require('playwright');
const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const headless = args.includes('--headless');
const uncapped = args.includes('--uncapped'); // vsync and the frame-rate limit off: intervals then show pipeline cost, not the (RDP-limited) display
const throttle = Number(flag('--throttle', '1'));
const runs = Number(flag('--runs', '3'));
const only = flag('--only', '')?.split(',').filter(Boolean);
const out = flag('--out', `results/chromium-${headless ? 'headless' : 'headed'}${uncapped ? '-uncapped' : ''}${throttle > 1 ? `-throttle${throttle}x` : ''}.json`);

const cpuLoad = () => new Promise((r) => { const a = os.cpus(); setTimeout(() => { const b = os.cpus(); let idle = 0, tot = 0; a.forEach((c, i) => { for (const k in c.times) { const d = b[i].times[k] - c.times[k]; tot += d; if (k === 'idle') idle += d; } }); r(+(100 * (1 - idle / tot)).toFixed(1)); }, 500); });

const browser = await chromium.launch({ headless, args: ['--disable-renderer-backgrounding', '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--enable-precise-memory-info', ...(uncapped ? ['--disable-gpu-vsync', '--disable-frame-rate-limit'] : []), ...(headless ? [] : ['--window-size=1700,1000', '--window-position=0,0'])] });
const ctx = await browser.newContext({ viewport: { width: 1620, height: 920 }, deviceScaleFactor: 1 });
const page = await ctx.newPage();
await page.goto(pathToFileURL(resolve(here, 'out/bench.html')).href);
const cdp = await ctx.newCDPSession(page);
if (throttle > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle });
await page.bringToFront();
const info = await page.evaluate(() => window.__bench.init());
const gpu = await page.evaluate(() => { const c = document.createElement('canvas').getContext('webgl'); const e = c?.getExtension('WEBGL_debug_renderer_info'); return e ? c.getParameter(e.UNMASKED_RENDERER_WEBGL) : 'n/a'; });
const result = { when: new Date().toISOString(), browser: browser.version(), playwright: require('playwright/package.json').version, headless, uncapped, throttle, gpu, host: { cpus: os.cpus().length, model: os.cpus()[0].model, platform: process.platform + ' ' + os.release() }, init: info, micro: await page.evaluate(() => window.__bench.micro()), coldFit: null, runs: [] };
const names = (await page.evaluate(() => window.__bench.scenarios)).filter((n) => !only?.length || only.includes(n));
result.coldFit = await page.evaluate(() => window.__bench.coldFit());
for (let r = 0; r < runs; r++) {
  const load = await cpuLoad();
  const row = { run: r + 1, cpuLoadBefore: load, scenarios: [] };
  for (const n of names) {
    const res = await page.evaluate((n) => window.__bench.run(n, ''), n);
    row.scenarios.push(res);
    console.log(`run ${r + 1} ${n}: ${res.fpsAvg} fps avg, median frame ${res.frameMsMedian} ms, p95 ${res.frameMsP95} ms, dropped ${res.dropped25ms} (${res.droppedPct}%), work p95 ${res.workMsP95} ms, rastered ${res.tilesRastered}`);
  }
  result.runs.push(row);
}
await ctx.close();
await browser.close();
writeFileSync(resolve(here, out), JSON.stringify(result, null, 2));
console.log('wrote', out);
