// Verifies an annotated copy: (a) input untouched + byte-prefix, (b) pdf.js getAnnotations, (c) qpdf/mutool,
// (d) pdftoppm + mutool renders and a changed-pixel count per annotation rect vs the original render.
// usage: node verify.mjs <original.pdf> <annotated.pdf> <tag> [password]
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { loadImage, createCanvas } from '@napi-rs/canvas';

const [, , orig, ann, tag, password] = process.argv;
const sha = (f) => createHash('sha256').update(readFileSync(f)).digest('hex');
const o = readFileSync(orig), a = readFileSync(ann);
const report = { orig, ann, tag, bytesOrig: o.length, bytesAnn: a.length, shaOrig: sha(orig) };
report.prefix = a.subarray(0, o.length).equals(o);

const doc = await pdfjs.getDocument({ data: new Uint8Array(a), password, verbosity: 0, isEvalSupported: false }).promise;
report.pages = doc.numPages;
report.pdfjsAnnotations = [];
for (let p = 1; p <= doc.numPages; p++) {
  const pg = await doc.getPage(p);
  for (const an of await pg.getAnnotations()) {
    report.pdfjsAnnotations.push({ page: p, subtype: an.subtype, rect: an.rect.map((n) => +n.toFixed(1)), hasAP: !!an.hasAppearance, contents: an.contentsObj?.str || an.contents || '', popup: !!(an.popupRef || an.hasPopup), borderW: an.borderStyle?.width });
  }
}
// pdf.js render of the annotated page with annotationMode ENABLE (uses AP streams)
const sh = (...args) => spawnSync('sh', ['tools/pdftools.sh', ...args], { encoding: 'utf8' });
const pw = password ? [`--password=${password}`] : [];
const q = sh('qpdf', ...pw, '--check', ann);
report.qpdf = { status: q.status, tail: (q.stdout + q.stderr).trim().split('\n').slice(-3).join(' | ') };
const mi = sh('mutool', 'info', ...(password ? ['-p', password] : []), ann);
report.mutoolInfo = { status: mi.status, err: mi.stderr.trim().split('\n').slice(0, 4).join(' | ') };
const mc = sh('mutool', 'clean', ...(password ? ['-p', password] : []), ann, `out/${tag}.mutool-clean.pdf`);
report.mutoolClean = { status: mc.status, err: mc.stderr.trim().split('\n').slice(0, 4).join(' | ') };

mkdirSync('out/render', { recursive: true });
const r = (f, name) => {
  const rp = sh('pdftoppm', '-r', '72', '-png', ...(password ? ['-upw', password] : []), f, `out/render/${name}.ppm`);
  const rm = sh('mutool', 'draw', ...(password ? ['-p', password] : []), '-r', '72', '-o', `out/render/${name}.mutool-%d.png`, f);
  return { pdftoppm: rp.status, pdftoppmErr: rp.stderr.trim().slice(0, 200), mutool: rm.status, mutoolErr: rm.stderr.trim().slice(0, 200) };
};
report.renderOrig = r(orig, `${tag}-orig`);
report.renderAnn = r(ann, `${tag}-ann`);
report.pixelDiffs = [];
const pngName = (name, i) => `out/render/${name}.ppm-${String(i).padStart(report.pages >= 10 ? 2 : 1, '0')}.png`;
for (const an of report.pdfjsAnnotations.filter((x) => x.subtype !== 'Popup')) {
  for (const [engine, nameOf] of [['pdftoppm', (n, i) => pngName(n, i)], ['mutool', (n, i) => `out/render/${n}.mutool-${i}.png`]]) {
    try {
      const i0 = await loadImage(nameOf(`${tag}-orig`, an.page));
      const i1 = await loadImage(nameOf(`${tag}-ann`, an.page));
      const cvs = (im) => { const c = createCanvas(im.width, im.height); const g = c.getContext('2d'); g.drawImage(im, 0, 0); return g; };
      const g0 = cvs(i0), g1 = cvs(i1);
      const H = i0.height; // 72 dpi: 1 px = 1 pt; for rotated pages rect is in user space, test only unrotated pages
      const [x1, y1, x2, y2] = an.rect;
      const sx = Math.max(0, Math.floor(x1)), sy = Math.max(0, Math.floor(H - y2)), w = Math.max(1, Math.ceil(x2 - x1)), h = Math.max(1, Math.ceil(y2 - y1));
      const d0 = g0.getImageData(sx, sy, w, h).data, d1 = g1.getImageData(sx, sy, w, h).data;
      let ch = 0; for (let k = 0; k < d0.length; k += 4) if (Math.abs(d0[k] - d1[k]) + Math.abs(d0[k + 1] - d1[k + 1]) + Math.abs(d0[k + 2] - d1[k + 2]) > 24) ch++;
      report.pixelDiffs.push({ subtype: an.subtype, page: an.page, engine, changedPixels: ch, of: w * h });
    } catch (e) { report.pixelDiffs.push({ subtype: an.subtype, engine, error: e.message.slice(0, 120) }); }
  }
}
report.shaOrigAfter = sha(orig);
report.origUnchanged = report.shaOrig === report.shaOrigAfter;
writeFileSync(`out/${tag}.verify.json`, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 1));
