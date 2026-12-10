// How much of the Android-vs-TS mismatch is edge anti-aliasing / sub-pixel placement? For each pixel pixelmatch flags, check whether the OTHER image has a pixel of
// similar darkness within `radius` px (a shift of at most that many pixels explains it). Also reports signed ink-mass bias and the centroid offset of the ink.
// Usage: node diff-edge.mjs [radius=1]
import { readFileSync, existsSync } from 'node:fs';
import { PNG } from 'pngjs';
import pixelmatch from 'pixelmatch';
const radius = Number(process.argv[2] ?? 1);
const names = ['dense-page', 'highlighter', 'shapes', 'heavy-hand', 'note20-p0'];
const load = (p) => PNG.sync.read(readFileSync(p));
const dark = (d, i) => (765 - d[i] - d[i + 1] - d[i + 2]) / 765;
for (const [la, a, lb, b] of [['ts', 'out/ts', 'android', 'android-renders'], ['wasm', 'out/wasm', 'android', 'android-renders']]) for (const n of names) {
  if (!existsSync(`${b}/${n}.png`)) continue;
  const A = load(`${a}/${n}.png`), B = load(`${b}/${n}.png`), w = A.width, h = A.height;
  const diff = new PNG({ width: w, height: h });
  const mism = pixelmatch(A.data, B.data, diff.data, w, h, { threshold: 0.1, includeAA: false });
  let explained = 0, total = 0, sumA = 0, sumB = 0, ax = 0, ay = 0, bx = 0, by = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4;
    const da = dark(A.data, i), db = dark(B.data, i);
    sumA += da; sumB += db; ax += da * x; ay += da * y; bx += db * x; by += db * y;
    if (diff.data[i] === 255 && diff.data[i + 1] === 0) { // diffColor red
      total++;
      let ok = false;
      for (let dy = -radius; dy <= radius && !ok; dy++) for (let dx = -radius; dx <= radius && !ok; dx++) {
        const xx = x + dx, yy = y + dy; if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
        const j = (yy * w + xx) * 4;
        if (Math.abs(dark(A.data, i) - dark(B.data, j)) < 0.12 || Math.abs(dark(B.data, i) - dark(A.data, j)) < 0.12) ok = true;
      }
      if (ok) explained++;
    }
  }
  console.log(`${la}-vs-${lb}`.padEnd(14), n.padEnd(12), `mismatched ${mism}`, `explained by <=${radius}px shift ${(100 * explained / Math.max(1, total)).toFixed(1)}%`, `ink mass ${la} ${sumA.toFixed(0)} vs ${lb} ${sumB.toFixed(0)} (${((sumA - sumB) / sumB * 100).toFixed(2)}%)`, `centroid dx ${(ax / sumA - bx / sumB).toFixed(3)} dy ${(ay / sumA - by / sumB).toFixed(3)} px`);
}
