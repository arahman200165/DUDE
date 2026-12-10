// node run.mjs [--throttle 4] [--runs 3]   (headless Chromium, 60 Hz BeginFrame, same as the main bench's headless run)
import { createRequire } from 'node:module';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { writeFileSync, readFileSync } from 'node:fs';
const here = dirname(fileURLToPath(import.meta.url));
const { chromium } = createRequire(resolve(here, '../../../../../../package.json'))('playwright');
const args = process.argv.slice(2); const flag = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const throttle = Number(flag('--throttle', '1')); const runs = Number(flag('--runs', '3'));
const scene = JSON.parse(readFileSync(resolve(here, 'out/scene-ex.json'), 'utf8'));
const b = await chromium.launch({ headless: true, args: ['--enable-precise-memory-info'] });
const ctx = await b.newContext({ viewport: { width: 1620, height: 920 } });
const page = await ctx.newPage();
page.on('pageerror', (e) => console.log('pageerror', e.message));
await page.goto(pathToFileURL(resolve(here, 'out/index.html')).href);
if (throttle > 1) await (await ctx.newCDPSession(page)).send('Emulation.setCPUThrottlingRate', { rate: throttle });
const init = await page.evaluate((s) => window.__ex.init(s), scene);
console.log('init', init);
const out = { when: new Date().toISOString(), browser: b.version(), throttle, init, runs: [] };
for (let r = 0; r < runs; r++) { const row = []; for (const n of await page.evaluate(() => window.__ex.scenarios)) { const res = await page.evaluate((n) => window.__ex.run(n), n); row.push(res); console.log(`run ${r + 1} ${n}: ${res.fpsAvg} fps, median ${res.frameMsMedian}, p95 ${res.frameMsP95}, dropped ${res.dropped25ms} (${res.droppedPct}%), work p95 ${res.workMsP95}`); } out.runs.push(row); }
writeFileSync(resolve(here, `../results/excalidraw${throttle > 1 ? `-throttle${throttle}x` : ''}.json`), JSON.stringify(out, null, 2));
await b.close();
