import { runJob } from './pool-sim.mjs'; import { resolve } from 'node:path';
const [, , cmd, ...rest] = process.argv; const c = cmd === 'node' ? process.execPath : resolve(cmd);
const r = await runJob({ requests: [{ id: 1, pdf: resolve('pdf-render/scan-a3-300.pdf'), page: 1, dpi: 300, out: resolve('bundle-out/rendered-a3.png') }], heapMb: 256, timeoutMs: 60000, cmd: c, extraEnv: process.env.SPIKE_NATIVE_DIR ? { SPIKE_NATIVE_DIR: process.env.SPIKE_NATIVE_DIR } : {}, args: [...rest.map(a => resolve(a)), '--internal-worker', 'render'] });
console.log('exit', JSON.stringify(r.exit), 'wall', r.wallMs, JSON.stringify(r.results[0] ?? {}), r.stderrTail);
