import { runJob } from './pool-sim.mjs'; import { resolve } from 'node:path';
const imgs = ['letter', 'a4', 'a3', 'a0'].map(n => resolve(`pdf-render/${n}-p1.png`));
console.log('--- one fresh child per page (fast, heap 256)');
for (const p of imgs) { const r = await runJob({ requests: [{ id: 1, path: p, model: 'fast' }], heapMb: 256, timeoutMs: 120000 }); const x = r.results[0] ?? {}; console.log(p.split(/[\\/]/).pop(), r.exit, r.killed ?? '', 'wall', r.wallMs, x.ok ? `rec ${x.recognizeMs.toFixed(0)} peakRSS ${x.peakRssMB} conf ${x.conf} words ${x.words}` : JSON.stringify(x) + r.stderrTail); }
console.log('--- all 4 pages sequentially in ONE child (memory growth)');
const r = await runJob({ requests: imgs.map((p, i) => ({ id: i, path: p, model: 'fast' })), heapMb: 256, timeoutMs: 120000 });
for (const x of r.results) console.log(x.id, x.ok ? `rec ${x.recognizeMs.toFixed(0)} rss ${x.rssMB} peak ${x.peakRssMB}` : x.error); console.log('wall', r.wallMs, r.exit);
