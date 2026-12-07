// node bench-child.mjs <engine> <fixture> <maxOldMb> <hardMs> : the Hub's actual worker model (child process + --max-old-space-size + wall-clock kill with taskkill /T)
import { spawn, spawnSync } from 'node:child_process';
const [engine, fixture, mb, hard] = process.argv.slice(2);
const t0 = performance.now();
const child = spawn(process.execPath, [`--max-old-space-size=${mb}`, 'child-extract.mjs', engine, fixture], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
let out = '', err = '', killed = false;
child.stdout.on('data', (d) => (out += d)); child.stderr.on('data', (d) => (err += d));
const timer = setTimeout(() => { killed = true; if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F']); else child.kill('SIGKILL'); }, Number(hard));
child.on('exit', (code, signal) => {
  clearTimeout(timer);
  const oom = /heap out of memory|Allocation failed/i.test(err);
  console.log(JSON.stringify({ engine, fixture, maxOldMb: Number(mb), wallMs: Math.round(performance.now() - t0), exit: code, signal, outcome: killed ? 'hard-timeout-killed' : oom ? 'oom-exit' : code === 0 ? 'ok' : 'crash', stderrHead: err.split('\n').find((l) => /FATAL|Error/.test(l))?.slice(0, 120) ?? null, result: out.trim().slice(0, 160) }));
});
