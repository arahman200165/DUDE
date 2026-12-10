import { runJob } from './pool-sim.mjs'; import { resolve, join } from 'node:path';
const [, , cmd, ...rest] = process.argv; // cmd = node | path to SEA exe ; rest = leading args (bundle path for node)
const mode = process.env.SPIKE_MODEL_MODE || 'embedded';
const p = resolve('pdf-render/letter-p1.png');
const extraEnv = { SPIKE_MODEL_MODE: mode, ...(process.env.SPIKE_NATIVE_DIR ? { SPIKE_NATIVE_DIR: process.env.SPIKE_NATIVE_DIR } : {}) };
const c = cmd === 'node' ? process.execPath : resolve(cmd);
const r = await runJob({ requests: [{ id: 1, path: p, model: 'fast' }], heapMb: 256, timeoutMs: 60000, cmd: c, args: [...rest.map(a => resolve(a)), '--internal-worker', 'tess'], extraEnv });
const x = r.results[0] ?? {}; console.log(mode, 'exit', JSON.stringify(r.exit), 'wall', r.wallMs, x.ok ? `ok conf ${x.conf} words ${x.words} load ${x.loadMs.toFixed(0)} rec ${x.recognizeMs.toFixed(0)} peakRSS ${x.peakRssMB} core ${x.core}` : JSON.stringify(x) + r.stderrTail);
