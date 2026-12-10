// Runs the Tesseract worker the way apps/hub/src/workers/worker-pool.ts runs a job worker: a child process with an
// allowlisted environment (WORKER_ENV_ALLOWLIST + TEMP/TMP/TMPDIR = scratch, NODE_OPTIONS=--max-old-space-size, marker), the scratch
// directory as cwd, stdio pipes, a wall-clock kill (taskkill /T on Windows) and one JSON line per message.
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
const here = dirname(fileURLToPath(import.meta.url));
const ALLOW = ['SystemRoot', 'windir', 'TZ', 'LANG', 'LC_ALL'];
export function buildEnv(scratch, heapMb, extra = {}) {
  const env = {}; for (const n of ALLOW) if (process.env[n] !== undefined) env[n] = process.env[n];
  Object.assign(env, extra);
  env.TEMP = env.TMP = env.TMPDIR = scratch; env.NODE_OPTIONS = `--max-old-space-size=${Math.max(16, heapMb)}`; env.DUDE_INTERNAL_WORKER = '1';
  return env;
}
function killTree(child) {
  if (child.pid !== undefined && process.platform === 'win32') { try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5000 }); } catch {} }
  try { child.kill('SIGKILL'); } catch {}
}
/** One "job": a fresh child, a list of requests answered in order. */
export function runJob({ requests, heapMb = 256, timeoutMs = 120000, workerScript = join(here, 'tess-worker.cjs'), cmd = process.execPath, args, extraEnv = {}, scratchRoot = join(tmpdir(), 'ss4-tess-scratch'), cwd }) {
  const scratch = join(scratchRoot, `job-${randomBytes(4).toString('hex')}`); mkdirSync(scratch, { recursive: true });
  return new Promise((resolveJob) => {
    const t0 = Date.now(); const results = []; let buf = '', err = '', killed;
    const child = spawn(cmd, args ?? [workerScript], { cwd: cwd ?? scratch, env: buildEnv(scratch, heapMb, extraEnv), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const timer = setTimeout(() => { killed = 'timeout'; killTree(child); }, timeoutMs);
    child.stderr.setEncoding('utf8'); child.stderr.on('data', (c) => { err = (err + c).slice(-4096); });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c) => {
      buf += c; let i;
      while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); try { results.push(JSON.parse(line)); } catch {} if (results.length === requests.length) child.stdin.end(); }
    });
    child.on('error', (e) => { clearTimeout(timer); resolveJob({ results, spawnError: String(e), wallMs: Date.now() - t0 }); });
    child.on('exit', (code, signal) => { clearTimeout(timer); try { rmSync(scratch, { recursive: true, force: true }); } catch {} resolveJob({ results, exit: { code, signal }, killed, wallMs: Date.now() - t0, stderrTail: err.slice(-600) }); });
    for (const r of requests) child.stdin.write(JSON.stringify(r) + '\n');
  });
}
