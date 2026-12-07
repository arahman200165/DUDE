import { parentPort, workerData } from 'node:worker_threads';
import { readFileSync } from 'node:fs';
import v8 from 'node:v8';
import { extract } from './pipeline.mjs';
const { engine, file, markdown = 'hand', repeat = 1, maxElems = 0 } = workerData;
const html = readFileSync(file, 'utf8');
const runs = [];
let last;
for (let i = 0; i < repeat; i++) {
  const t0 = performance.now();
  last = await extract(engine, html, 'https://example.com/articles/x', { markdown, maxElemsToParse: maxElems });
  runs.push({ totalMs: Math.round(performance.now() - t0), ...Object.fromEntries(Object.entries(last.T).map(([k, v]) => [k, Math.round(v)])) });
}
const h = v8.getHeapStatistics();
parentPort.postMessage({ ok: true, runs, article: last.article, mdLen: last.markdown?.length ?? null, sanitizedLen: last.sanitizedHtml?.length ?? null, readabilityHtmlLength: last.readabilityHtmlLength ?? null, heapUsedMb: Math.round(h.used_heap_size / 1048576), heapTotalMb: Math.round(h.total_heap_size / 1048576), rssMb: Math.round(process.memoryUsage().rss / 1048576) });
