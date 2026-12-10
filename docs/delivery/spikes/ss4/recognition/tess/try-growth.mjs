import { runJob } from './pool-sim.mjs'; import { resolve } from 'node:path';
const p = resolve('pdf-render/letter-p1.png');
const r = await runJob({ requests: Array.from({ length: 12 }, (_, i) => ({ id: i, path: p, model: 'fast' })), heapMb: 256, timeoutMs: 120000 });
console.log(r.results.map(x => `${x.recognizeMs.toFixed(0)}ms/${x.rssMB}MB`).join('  ')); console.log('peak', Math.max(...r.results.map(x => x.peakRssMB)), 'wall', r.wallMs, JSON.stringify(r.exit));
