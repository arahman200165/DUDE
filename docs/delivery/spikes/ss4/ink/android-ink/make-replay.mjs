// Prepares the device files: replay.json (fixture strokes placed in the 340x560 CSS px ink container, for the in-process stylus driver)
// and note20-p0.json (page 0 of the 20-page fixture), then pushes them with the fixtures to the app's external files dir.
// Usage: node make-replay.mjs <serial> <package>
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));
const fx = (n) => JSON.parse(readFileSync(resolve(here, '../fixtures', n + '.json'), 'utf8'));
const out = resolve(here, '.tmp'); mkdirSync(out, { recursive: true });

const dense = fx('dense-page');
const strokes = [];
for (const s of dense.strokes) {
  if (s.pts.length / 6 < 12) continue;
  const n = s.pts.length / 6;
  const xs = [], ys = [];
  for (let i = 0; i < n; i++) { xs.push(s.pts[i * 6]); ys.push(s.pts[i * 6 + 1]); }
  const w = Math.max(...xs) - Math.min(...xs), h = Math.max(...ys) - Math.min(...ys);
  if (w > 120 || h > 120) continue;
  const k = strokes.length, col = k % 5, row = Math.floor(k / 5);
  const ox = 15 + col * 64 - Math.min(...xs), oy = 20 + (row % 8) * 66 - Math.min(...ys);
  const pts = [];
  for (let i = 0; i < n; i++) pts.push(+(s.pts[i * 6] + ox).toFixed(3), +(s.pts[i * 6 + 1] + oy).toFixed(3), s.pts[i * 6 + 2], s.pts[i * 6 + 3], s.pts[i * 6 + 4], s.pts[i * 6 + 5]);
  strokes.push({ pts });
  if (strokes.length >= 40) break;
}
writeFileSync(resolve(out, 'replay.json'), JSON.stringify({ strokes }));
const big = fx('big-note20');
writeFileSync(resolve(out, 'note20-p0.json'), JSON.stringify({ ...big, name: 'note20-p0', strokes: big.strokes.filter((s) => (s.page ?? 0) === 0) }));
console.log('replay strokes', strokes.length, 'points', strokes.reduce((a, s) => a + s.pts.length / 6, 0));
const [serial, pkg] = process.argv.slice(2);
if (serial) {
  const dir = `/sdcard/Android/data/${pkg}/files`;
  const adb = (...a) => { const r = spawnSync('adb', ['-s', serial, ...a], { encoding: 'utf8' }); if (r.status) console.log(r.stderr || r.stdout); };
  adb('shell', 'mkdir', '-p', dir);
  for (const f of ['replay.json', 'note20-p0.json']) adb('push', resolve(out, f), `${dir}/${f}`);
  for (const f of ['dense-page', 'highlighter', 'shapes', 'heavy-hand']) adb('push', resolve(here, '../fixtures', f + '.json'), `${dir}/${f}.json`);
}
