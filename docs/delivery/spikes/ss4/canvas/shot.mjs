import { createRequire } from 'node:module';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));
const { chromium } = createRequire(resolve(here, '../../../../../package.json'))('playwright');
const b = await chromium.launch({ headless: true });
const p = await (await b.newContext({ viewport: { width: 1620, height: 920 } })).newPage();
p.on('console', (m) => console.log('console', m.text()));
p.on('pageerror', (e) => console.log('pageerror', e.message));
await p.goto(pathToFileURL(resolve(here, 'out/bench.html')).href);
await p.evaluate(() => window.__bench.init());
for (const [name, v] of [['fit', null], ['z1', [-3000, -2000, 1]], ['z3', [-9000, -6000, 3]]]) {
  await p.evaluate(async ([v]) => { const e = window.__engine; if (v) e.setView(...v); else e.fit(); let n = 0; do { await new Promise((r) => requestAnimationFrame(r)); e.renderFrame(); n++; } while (e.pending && n < 300); }, [v]);
  await p.screenshot({ path: resolve(here, `out/shot-${name}.png`) });
}
await b.close();
