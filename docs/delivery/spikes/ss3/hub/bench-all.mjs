// node bench-all.mjs  -> runs every (engine, fixture, limit) in its own process (worker_threads Worker + resourceLimits), writes bench-results.jsonl
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const lines = [];
const fixtures = ['article', 'large-real', 'h-entities', 'h-wide-200k', 'h-big-attr', 'h-many-attrs', 'h-doctype-bomb', 'h-deep-nesting', 'h-unclosed-formatting', 'pathological', 'hostile'];
for (const fixture of fixtures) for (const limit of [128, 256]) for (const engine of ['linkedom', 'jsdom']) {
  const r = spawnSync(process.execPath, ['bench-one.mjs', engine, fixture, String(limit), '25000', fixture === 'article' ? '3' : '1'], { encoding: 'utf8', timeout: 120000 });
  const line = (r.stdout || '').trim().split('\n').pop() || JSON.stringify({ engine, fixture, limitMb: limit, outcome: 'harness-failed', status: r.status, signal: r.signal });
  console.log(line.slice(0, 260));
  lines.push(line);
}
writeFileSync('bench-results.jsonl', lines.join('\n') + '\n');
