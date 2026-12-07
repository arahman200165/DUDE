// node bench-one.mjs <engine> <fixture> <maxOldGenMb> <hardTimeoutMs> [repeat] [markdown] [maxElems]  -> one JSON line
import { Worker } from 'node:worker_threads';
const [engine, fixture, limit, hard, repeat = '1', markdown = 'hand', maxElems = '0'] = process.argv.slice(2);
const started = performance.now();
const w = new Worker(new URL('./extract-worker.mjs', import.meta.url), {
  workerData: { engine, file: `fixtures/${fixture}.html`, repeat: Number(repeat), markdown, maxElems: Number(maxElems) },
  resourceLimits: { maxOldGenerationSizeMb: Number(limit), maxYoungGenerationSizeMb: 32, stackSizeMb: 4 },
});
let outcome = null;
const done = (extra) => {
  const ru = process.resourceUsage();
  console.log(JSON.stringify({ engine, fixture, limitMb: Number(limit), wallMs: Math.round(performance.now() - started), parentMaxRssMb: Math.round(ru.maxRSS / 1024), ...extra }));
  process.exit(0);
};
let killed = false;
const timer = setTimeout(async () => { killed = true; await w.terminate(); done({ outcome: 'hard-timeout-killed', hardMs: Number(hard) }); }, Number(hard));
w.on('message', (m) => { outcome = m; });
w.on('error', (e) => { clearTimeout(timer); done({ outcome: 'worker-error', code: e.code ?? null, name: e.name, message: String(e.message).slice(0, 120) }); });
w.on('exit', (code) => { if (killed) return; clearTimeout(timer); done(outcome ? { outcome: 'ok', ...outcome } : { outcome: 'exit-without-result', code }); });
