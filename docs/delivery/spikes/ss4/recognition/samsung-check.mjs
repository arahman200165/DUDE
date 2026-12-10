// Owner check for a REAL Samsung Notes PDF export (PD-231, Milestone 964 part B).   node samsung-check.mjs <export.pdf> [--exe build\recognizer-spike.exe] [--scale 3]
// Prints COUNTS ONLY: pages, text-layer pages, image-only pages, paint paths, pen paths, skipped paths, recovered strokes and points, how the outlines were recovered,
// and the number of recognized non-space characters. It never prints, writes or logs any recognized text, path coordinates or page content (the stroke file handed to the
// recognizer goes to a temp file that is deleted at once). Run from the spike folder after `npm install` (needs pdfjs-dist; the recognizer is optional: build with build.ps1).
import { readFileSync, existsSync, writeFileSync, rmSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process'; import { tmpdir } from 'node:os'; import { join, resolve, dirname } from 'node:path'; import { fileURLToPath } from 'node:url';
import { openPdf, recoverPage, toInkJson } from './samsung/recover-lib.mjs';
const here = dirname(fileURLToPath(import.meta.url));
const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : d; };
const file = process.argv[2]; if (!file || file.startsWith('--') || !existsSync(file)) { console.error('usage: node samsung-check.mjs <export.pdf> [--exe path] [--scale 3]'); process.exit(2); }
const exe = resolve(here, arg('exe', 'build/recognizer-spike.exe')); const scale = +arg('scale', 3); const haveExe = existsSync(exe);
const t0 = Date.now(); const { pdfjs, doc } = await openPdf(readFileSync(file));
const total = { pages: doc.numPages, textLayerPages: 0, imageOnlyPages: 0, pagesWithVectorInk: 0, pagesWithStrokes: 0, paintPaths: 0, penPaths: 0, fillPaths: 0, strokePaths: 0, skippedBackground: 0, skippedTemplateRule: 0, skippedPale: 0, imageOps: 0, strokes: 0, points: 0, outlinesPaired: 0, outlinesSkeleton: 0, recognizedChars: 0, pagesRecognized: 0, pagesRecognitionFailed: 0 };
const perPage = [];
for (let n = 1; n <= doc.numPages; n++) {
  const page = await doc.getPage(n); const vp = page.getViewport({ scale: 1 });
  const textChars = (await page.getTextContent()).items.reduce((c, i) => c + String(i.str ?? '').replace(/\s/g, '').length, 0); if (textChars >= 3) total.textLayerPages++;
  const stats = { paired: 0, skeleton: 0 }; const r = recoverPage(pdfjs, await page.getOperatorList(), vp, { stats });
  total.paintPaths += r.paintItems; total.penPaths += r.penPaths; total.fillPaths += r.fillPaths; total.strokePaths += r.strokePaths; total.imageOps += r.counts.images;
  total.skippedBackground += r.skipped.background; total.skippedTemplateRule += r.skipped['template-rule']; total.skippedPale += r.skipped.pale; total.outlinesPaired += stats.paired; total.outlinesSkeleton += stats.skeleton;
  const pts = r.strokes.reduce((s, x) => s + x.length, 0); total.strokes += r.strokes.length; total.points += pts; if (r.paintItems > 0) total.pagesWithVectorInk++; if (r.strokes.length) total.pagesWithStrokes++;
  if (r.paintItems === 0 && r.counts.images > 0 && textChars < 3) total.imageOnlyPages++;
  let chars = null;
  if (haveExe && r.strokes.length) {
    const tmp = join(tmpdir(), `samsung-check-${process.pid}-${n}.json`); writeFileSync(tmp, JSON.stringify(toInkJson(r.strokes, scale)));
    try { const p = spawnSync(exe, ['ink', tmp, '--mode', 'recognizer'], { encoding: 'utf8', maxBuffer: 64 << 20, timeout: 120000 }); const j = JSON.parse(p.stdout); const text = j?.recognizer?.text; if (typeof text === 'string') { chars = text.replace(/\s/g, '').length; total.recognizedChars += chars; total.pagesRecognized++; } else total.pagesRecognitionFailed++; }
    catch { total.pagesRecognitionFailed++; } finally { rmSync(tmp, { force: true }); }
  }
  perPage.push({ page: n, textChars, paintPaths: r.paintItems, penPaths: r.penPaths, strokes: r.strokes.length, points: pts, imageOps: r.counts.images, recognizedChars: chars });
}
console.log('samsung-check (counts only; no content is printed)');
console.log(JSON.stringify({ fileBytes: statSync(file).size, ...total, recognizer: haveExe ? 'used' : 'not found (counts of recovery only; build build.ps1 or pass --exe)', elapsedMs: Date.now() - t0 }, null, 1));
console.log('per page:'); for (const p of perPage.slice(0, 200)) console.log(' ', JSON.stringify(p)); if (perPage.length > 200) console.log(`  ... ${perPage.length - 200} more pages`);
process.exit(0);
