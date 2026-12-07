// Parent-side harness: run one parse in a resource-limited worker with a wall-clock timeout.
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';

const WORKER = fileURLToPath(new URL('./mail-parse-worker.mjs', import.meta.url));

export const DEFAULT_LIMITS = { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 };

/** Resolves to {status:'ok'|'parse-error'|'timeout'|'oom'|'worker-error', ...}. Never rejects, never throws into the parent. */
export function parseInWorker(raw, { timeoutMs = 10_000, resourceLimits = DEFAULT_LIMITS, hang = false, oom = false, parseOptions } = {}) {
  return new Promise((resolve) => {
    const started = performance.now();
    let rssPeak = process.memoryUsage().rss;
    const rssBase = rssPeak;
    const sampler = setInterval(() => { rssPeak = Math.max(rssPeak, process.memoryUsage().rss); }, 10);
    const worker = new Worker(WORKER, { resourceLimits, workerData: { parseOptions } });
    let done = false;
    const finish = (r) => {
      if (done) return; done = true;
      clearTimeout(timer); clearInterval(sampler);
      rssPeak = Math.max(rssPeak, process.memoryUsage().rss);
      worker.terminate().catch(() => {});
      resolve({ wallMs: +(performance.now() - started).toFixed(0), rssPeakDeltaMb: +((rssPeak - rssBase) / 1048576).toFixed(0), ...r });
    };
    const timer = setTimeout(() => finish({ status: 'timeout' }), timeoutMs);
    worker.on('message', (m) => finish(m.ok ? { status: 'ok', parseMs: +m.ms.toFixed(0), heapUsedMb: m.heapUsedMb, summary: m.summary }
      : { status: 'parse-error', parseMs: +m.ms.toFixed(0), code: m.code, error: m.error }));
    worker.on('error', (e) => finish({ status: e?.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'oom' : 'worker-error', code: e?.code, error: String(e?.message).slice(0, 120) }));
    worker.on('exit', (code) => finish({ status: 'worker-error', error: `exit ${code}` }));
    // Transfer a copy so the parent keeps its buffer (a real Hub would transfer the ownership).
    const u8 = new Uint8Array(raw); // copy
    worker.postMessage({ id: 1, raw: u8, hang, oom }, [u8.buffer]);
  });
}
