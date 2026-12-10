import { runJob } from './pool-sim.mjs'; import { resolve } from 'node:path';
for (const [img, cap] of [['letter', 256], ['letter', 128], ['a3', 256], ['a3', 512], ['a0', 256], ['a0', 512]]) {
  const r = await runJob({ requests: [{ id: 1, path: resolve(`pdf-render/${img}-p1.png`), model: 'fast', wasmMaxMB: cap }], heapMb: 256, timeoutMs: 60000 });
  const x = r.results[0] ?? {};
  console.log(img, 'wasmMax', cap, 'MB ->', x.ok ? `ok peakRSS ${x.peakRssMB} words ${x.words} conf ${x.conf}` : `FAIL ${(x.error ?? '').slice(0, 90)}`, 'exit', JSON.stringify(r.exit), r.killed ?? '', (r.stderrTail || '').slice(0, 120).replace(/\n/g, ' '));
}
