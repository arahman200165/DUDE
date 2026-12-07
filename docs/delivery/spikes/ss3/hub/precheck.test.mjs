// node precheck.test.mjs : verdict + time of the linear pre-scan on every fixture
import { readFileSync, readdirSync } from 'node:fs';
import { precheckHtml } from './precheck.mjs';
for (const f of readdirSync('fixtures').filter((x) => x.endsWith('.html')).sort()) {
  const html = readFileSync(`fixtures/${f}`, 'utf8');
  const t = performance.now();
  const r = precheckHtml(html);
  console.log(f.padEnd(28), String((html.length / 1048576).toFixed(2)).padStart(6), 'MiB', (performance.now() - t).toFixed(1).padStart(7), 'ms', JSON.stringify(r));
}
