// Both candidates over the whole fixture set: prefix, qpdf, pdf.js parse-back count, changed pixels on the annotated page.
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { loadImage, createCanvas } from '@napi-rs/canvas';
import { writeAnnotations } from './lib/pdflib-writer.mjs';
import { lineBox, quadOf, rectOf } from './lib/geom.mjs';

const T = pdfjs.AnnotationEditorType;
const sh = (...a) => spawnSync('sh', ['tools/pdftools.sh', ...a], { encoding: 'utf8' });
const ALL = [['text', 0, undefined], ['multipage', 4, undefined], ['rotated', 1, undefined], ['scanned', 0, undefined], ['encrypted', 0, 'userpw'], ['text-objstm', 0, undefined], ['text-linearized', 0, undefined]];
const FIX = process.env.ONLY ? ALL.filter((f) => process.env.ONLY.split(',').includes(f[0])) : ALL;
const rows = [];
const b0 = lineBox(0), b1 = lineBox(1);

function setB(pg) {
  return [
    { page: pg, type: 'Highlight', color: [255, 235, 59], opacity: 0.5, quads: quadOf(b0), rect: rectOf(b0), popup: { contents: 'c', rect: [400, 600, 500, 650] } },
    { page: pg, type: 'Underline', color: [0, 0, 255], quads: quadOf(b1), rect: rectOf(b1, 1) },
    { page: pg, type: 'StrikeOut', color: [255, 0, 0], quads: quadOf(lineBox(2)), rect: rectOf(lineBox(2), 1) },
    { page: pg, type: 'Ink', color: [200, 0, 0], width: 3, strokes: [[100, 500, 150, 540, 200, 480, 260, 540, 320, 500]], rect: [95, 475, 325, 545] },
    { page: pg, type: 'Text', rect: [400, 600, 420, 620], contents: 'note', color: [255, 235, 59], popup: { contents: 'note', rect: [430, 560, 560, 620] } },
    { page: pg, type: 'FreeText', color: [0, 0, 0], fontSize: 12, contents: 'Typed text box', rect: [72, 400, 300, 440] },
  ];
}
async function writeA(bytes, pg, password) {
  const task = pdfjs.getDocument({ data: bytes.slice(), password, verbosity: 0, isEvalSupported: false });
  const doc = await task.promise; const st = doc.annotationStorage;
  const base = { pageIndex: pg, rotation: 0, user: 'DUDE', date: new Date('2026-12-10T12:00:00Z') };
  st.setValue('pdfjs_internal_editor_0', { ...base, annotationType: T.HIGHLIGHT, color: [255, 235, 59], opacity: 0.5, thickness: 0, quadPoints: quadOf(b0), outlines: [[b0.x1, b0.y2, b0.x2, b0.y2, b0.x2, b0.y1, b0.x1, b0.y1]], rect: rectOf(b0), popup: { contents: 'c', rect: [400, 600, 500, 650], deleted: false } });
  const pts = [100, 500, 150, 540, 200, 480, 260, 540, 320, 500]; const line = [pts[0], pts[1], pts[0], pts[1], pts[0], pts[1]];
  for (let i = 2; i < pts.length; i += 2) line.push(NaN, NaN, NaN, NaN, pts[i], pts[i + 1]);
  st.setValue('pdfjs_internal_editor_1', { ...base, annotationType: T.INK, color: [200, 0, 0], opacity: 1, thickness: 3, paths: { lines: [line], points: [pts] }, rect: [95, 475, 325, 545] });
  st.setValue('pdfjs_internal_editor_2', { ...base, annotationType: T.FREETEXT, color: [0, 0, 0], fontSize: 12, value: 'Typed text box', rect: [72, 400, 300, 440] });
  const out = await doc.saveDocument(); await task.destroy(); return out;
}
async function pagePixels(file, page, password) {
  const r = sh('pdftoppm', '-r', '72', '-png', '-f', String(page + 1), '-l', String(page + 1), ...(password ? ['-upw', password] : []), file, file.replace(/\.pdf$/, '') + '.px');
  const dir = file.replace(/[^/]*$/, ''); const name = file.replace(/^.*\//, '').replace(/\.pdf$/, '') + '.px';
  const ls = sh('sh', '-c', `ls ${dir}${name}*`).stdout.trim().split('\n').pop();
  return { r, ls };
}
for (const [name, pg, password] of FIX) {
  const input = `fixtures/${name}.pdf`; const bytes = new Uint8Array(readFileSync(input));
  for (const cand of ['A-pdfjs', 'B-pdflib']) {
    const row = { fixture: name, candidate: cand, page: pg + 1 };
    const out = `out/matrix-${name}-${cand}.pdf`;
    try {
      const res = cand === 'A-pdfjs' ? await writeA(bytes, pg, password) : await writeAnnotations(bytes, setB(pg), { password, date: new Date('2026-12-10T12:00:00Z') });
      writeFileSync(out, res);
      row.prefix = Buffer.from(res.subarray(0, bytes.length)).equals(Buffer.from(bytes));
      const q = sh('qpdf', ...(password ? [`--password=${password}`] : []), '--check', out);
      row.qpdf = q.status === 0 ? 'ok' : (q.stdout + q.stderr).trim().split('\n').slice(0, 2).join(' | ');
      const m = sh('mutool', 'draw', ...(password ? ['-p', password] : []), '-r', '72', '-o', `out/render/mx-${name}-${cand}.png`, out, String(pg + 1));
      const m0 = sh('mutool', 'draw', ...(password ? ['-p', password] : []), '-r', '72', '-o', `out/render/mx-${name}-orig.png`, input, String(pg + 1));
      const d = await (async () => {
        const i1 = await loadImage(`out/render/mx-${name}-${cand}.png`), i0 = await loadImage(`out/render/mx-${name}-orig.png`);
        const px = (im) => { const c = createCanvas(im.width, im.height); const g = c.getContext('2d'); g.drawImage(im, 0, 0); return g.getImageData(0, 0, im.width, im.height).data; };
        const a = px(i0), b = px(i1); let ch = 0; for (let k = 0; k < a.length; k += 4) if (Math.abs(a[k] - b[k]) + Math.abs(a[k + 1] - b[k + 1]) + Math.abs(a[k + 2] - b[k + 2]) > 24) ch++; return ch;
      })();
      row.changedPixelsMutool = d; row.mutoolDrawStatus = m.status;
      const doc = await pdfjs.getDocument({ data: new Uint8Array(res), password, verbosity: 0, isEvalSupported: false }).promise;
      const pgx = await doc.getPage(pg + 1); const an = await pgx.getAnnotations();
      row.pdfjsSubtypes = an.map((x) => x.subtype).join(',');
    } catch (e) { row.error = e.message.slice(0, 160); }
    rows.push(row);
  }
}
writeFileSync(process.env.ONLY ? 'out/matrix-extra.json' : 'out/matrix.json', JSON.stringify(rows, null, 1));
console.table(rows.map(({ fixture, candidate, prefix, qpdf, changedPixelsMutool, pdfjsSubtypes, error }) => ({ fixture, candidate, prefix, qpdf, changedPixelsMutool, pdfjsSubtypes, error })));
