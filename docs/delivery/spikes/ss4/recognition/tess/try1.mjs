import { runJob } from './pool-sim.mjs'; import { resolve } from 'node:path';
const p = resolve('corpus/printed/printed-arial-11pt.png');
for (const heap of [256, 512]) { const r = await runJob({ requests: [{ id: 1, op: 'ocr', path: p, model: 'fast' }], heapMb: heap, timeoutMs: 60000 }); console.log(heap, r.exit, r.killed, r.wallMs, JSON.stringify({ ...r.results[0], text: undefined }), r.stderrTail); }
