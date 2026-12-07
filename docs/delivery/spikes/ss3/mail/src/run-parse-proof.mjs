import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseInWorker } from './parse-in-worker.mjs';

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'out', 'fixtures');
const rows = [];
for (const f of readdirSync(dir).sort()) {
  const raw = readFileSync(join(dir, f));
  const r = await parseInWorker(raw, { timeoutMs: 15_000 });
  rows.push({ fixture: f.replace('.eml', ''), bytes: raw.length, status: r.status, wallMs: r.wallMs, parseMs: r.parseMs ?? '-', heapMb: r.heapUsedMb ?? '-', rssDMb: r.rssPeakDeltaMb, note: r.code ?? r.error ?? '' });
}
console.table(rows);
// synthetic hang -> wall-clock kill
const hang = await parseInWorker(Buffer.from('x'), { timeoutMs: 1000, hang: true });
console.log('synthetic CPU-spin worker:', hang.status, 'after', hang.wallMs, 'ms; parent alive');
// memory limit: 25 MiB parse under a 48 MB old-gen cap
const oom = await parseInWorker(readFileSync(join(dir, 'big-25MiB.eml')), { timeoutMs: 15_000, resourceLimits: { maxOldGenerationSizeMb: 48, maxYoungGenerationSizeMb: 8 } });
console.log('25 MiB under 48 MB heap cap:', oom.status, oom.code ?? '', 'wall', oom.wallMs, 'ms');
const oom2 = await parseInWorker(readFileSync(join(dir, 'big-25MiB.eml')), { timeoutMs: 15_000, resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16 } });
console.log('25 MiB under 128 MB heap cap:', oom2.status, oom2.code ?? '', 'wall', oom2.wallMs, 'ms parse', oom2.parseMs, 'heap', oom2.heapUsedMb);
const ok = rows.filter((r) => ['plain-text','alternative-html','inline-cid-pdf','iso-8859-1','shift-jis','windows-1256','rfc2047-headers','nested-rfc822'].includes(r.fixture));
console.log('---- decoded content ----');
for (const n of ['iso-8859-1','shift-jis','windows-1256','rfc2047-headers','nested-rfc822','inline-cid-pdf','truncated','malformed']) {
  const r = await parseInWorker(readFileSync(join(dir, n + '.eml')));
  console.log(n, JSON.stringify(r.summary ?? r, (k, v) => v, 0));
}
const oomR = await parseInWorker(Buffer.from('x'), { timeoutMs: 15_000, oom: true, resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 8 } });
console.log('synthetic JS-heap exhaustion under 64 MB cap:', oomR.status, oomR.code ?? '', 'after', oomR.wallMs, 'ms; parent alive, parent rss MB', Math.round(process.memoryUsage().rss / 1048576));
