// Visual diff (pixelmatch). Usage: node diff.mjs
//   always:  ts vs wasm (the TS port against the google/ink C++ core compiled to WASM, i.e. the same code Android runs)
//   when android-renders/<name>.png exist: ts vs android, wasm vs android
// Metric per image pair:  mismatched = pixels pixelmatch flags at threshold 0.1 (anti-aliasing differences excluded);
//   inkUnion = pixels that are non-white in either image;  ratio = mismatched / inkUnion.
//   coverageDelta = |sum(darkness a) - sum(darkness b)| / sum(darkness b)   (global ink mass, catches a systematically thicker/thinner pen)
// Proposed pass threshold for the TS port (PD-217): ratio <= 0.05 and coverageDelta <= 0.05 on every fixture.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { PNG } from 'pngjs';
import pixelmatch from 'pixelmatch';

const NAMES = ['dense-page', 'highlighter', 'shapes', 'heavy-hand', 'note20-p0'];
const LIMIT = { ratio: 0.05, coverageDelta: 0.05 };
mkdirSync('out/diff', { recursive: true });
const load = (p) => PNG.sync.read(readFileSync(p));
const darkness = (img) => { let s = 0; for (let i = 0; i < img.data.length; i += 4) s += (765 - img.data[i] - img.data[i + 1] - img.data[i + 2]) / 765 * (img.data[i + 3] / 255); return s; };

function compare(label, pa, pb, name) {
  if (!existsSync(pa) || !existsSync(pb)) return null;
  const a = load(pa), b = load(pb);
  if (a.width !== b.width || a.height !== b.height) return { label, name, error: `size mismatch ${a.width}x${a.height} vs ${b.width}x${b.height}` };
  const diff = new PNG({ width: a.width, height: a.height });
  const mismatched = pixelmatch(a.data, b.data, diff.data, a.width, a.height, { threshold: 0.1, includeAA: false, diffColor: [255, 0, 0], aaColor: [255, 200, 0] });
  let union = 0;
  for (let i = 0; i < a.data.length; i += 4) if (a.data[i] < 250 || b.data[i] < 250 || a.data[i + 1] < 250 || b.data[i + 1] < 250) union++;
  const da = darkness(a), db = darkness(b);
  writeFileSync(`out/diff/${label}-${name}.png`, PNG.sync.write(diff));
  const ratio = mismatched / Math.max(1, union);
  const coverageDelta = Math.abs(da - db) / Math.max(1e-9, db);
  return { label, name, mismatched, inkUnion: union, ratio: +ratio.toFixed(4), coverageDelta: +coverageDelta.toFixed(4), pass: ratio <= LIMIT.ratio && coverageDelta <= LIMIT.coverageDelta };
}

const rows = [];
for (const n of NAMES) {
  rows.push(compare('ts-vs-wasm', `out/ts/${n}.png`, `out/wasm/${n}.png`, n));
  rows.push(compare('ts-vs-android', `out/ts/${n}.png`, `android-renders/${n}.png`, n));
  rows.push(compare('wasm-vs-android', `out/wasm/${n}.png`, `android-renders/${n}.png`, n));
}
const out = rows.filter(Boolean);
writeFileSync('out/diff-summary.json', JSON.stringify(out, null, 1));
if (!existsSync('android-renders/dense-page.png')) console.log('(no android-renders/*.png yet: part B has not delivered them; ts-vs-android and wasm-vs-android are PENDING)');
for (const r of out) console.log(r.label.padEnd(16), r.name.padEnd(12), r.error ?? `mismatched ${String(r.mismatched).padStart(7)}  inkUnion ${String(r.inkUnion).padStart(7)}  ratio ${r.ratio}  coverageDelta ${r.coverageDelta}  ${r.pass ? 'PASS' : 'FAIL'}`);
