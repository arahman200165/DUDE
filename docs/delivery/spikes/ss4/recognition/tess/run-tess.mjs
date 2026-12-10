// Tesseract over the part-A corpus, one fresh worker child per image (the Hub spawns per job), results in the part-A shape so
// `node score.mjs results/tess-<model>` scores them.   node tess/run-tess.mjs [--model fast|best] [--heap 256] [--reps 1]
import { readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runJob } from './pool-sim.mjs';
const here = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : d; };
const model = arg('model', 'fast'), heap = +arg('heap', 256), reps = +arg('reps', 1), only = arg('only', '');
const out = join(here, 'results', `tess-${model}`, 'ocr'); mkdirSync(out, { recursive: true });
const median = a => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
for (const d of ['printed', 'photo', 'handwriting-img', 'strokes-png']) {
  for (const f of readdirSync(join(here, 'corpus', d)).filter(n => /\.(png|jpg)$/.test(n) && n.includes(only))) {
    const walls = [], rss = [], recs = []; let first;
    for (let i = 0; i < reps; i++) {
      const r = await runJob({ requests: [{ id: 1, op: 'ocr', path: join(here, 'corpus', d, f), model }], heapMb: heap, timeoutMs: 120000 });
      walls.push(r.wallMs); const x = r.results[0] ?? { ok: false, error: 'no result', exit: r.exit, killed: r.killed, stderr: r.stderrTail };
      if (i === 0) first = x; if (x.ok) { rss.push(x.peakRssMB); recs.push(x.recognizeMs); }
    }
    const name = f.replace(/\.[^.]+$/, '');
    writeFileSync(join(out, name + '.json'), JSON.stringify({ ...first, timingMs: { recognize: first.recognizeMs }, wallMs: walls, wallMedianMs: +median(walls).toFixed(1), peakRssMB: rss.length ? Math.max(...rss) : null }, null, 1));
    console.log(model.padEnd(4), name.padEnd(34), first.ok ? 'ok' : 'FAIL ' + first.error, 'wall', median(walls) + ' ms', 'rec', first.recognizeMs?.toFixed(0), 'rss', first.peakRssMB);
  }
}
