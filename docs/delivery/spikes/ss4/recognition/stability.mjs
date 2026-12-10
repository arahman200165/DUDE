// Repeats each ink sample N times per API (one API per process) and counts crashes / non-zero exits. Also reproduces the
// "both APIs in one process" crash with --mode both.   node stability.mjs [N=10]
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));
const exe = resolve(here, 'build/recognizer-spike.exe');
const N = +(process.argv[2] || 10);
const files = readdirSync(join(here, 'corpus/strokes')).filter(f => f.endsWith('.json'));
const tally = {};
for (const mode of ['analyzer', 'recognizer', 'both']) {
  let runs = 0, bad = 0; const codes = {};
  for (const f of files) for (let i = 0; i < N; i++) {
    const p = spawnSync(exe, ['ink', join(here, 'corpus/strokes', f), '--mode', mode], { encoding: 'utf8', maxBuffer: 64 << 20 });
    runs++; if (p.status !== 0) { bad++; codes[p.status] = (codes[p.status] || 0) + 1; }
  }
  tally[mode] = { runs, nonZeroExit: bad, codes };
  console.log(mode, tally[mode]);
}
