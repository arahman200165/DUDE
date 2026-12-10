import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { buildPageText, anchorFromRange, resolveAnchor, quadsToViewport, charsInQuads, quadsToPdfAnnotation } from './lib/anchor.mjs';

const open = (f) => pdfjs.getDocument({ data: new Uint8Array(readFileSync(f)), verbosity: 0, isEvalSupported: false }).promise;
// width of a prefix measured with a canvas font: what the pdf.js text layer does to scale a span to the item width
const cv = createCanvas(10, 10).getContext('2d');
const measure = (s, item) => { cv.font = `${Math.hypot(item.transform[2], item.transform[3])}px sans-serif`; return cv.measureText(s).width; };
const sh = (...a) => spawnSync('sh', ['tools/pdftools.sh', ...a], { encoding: 'utf8' });

async function pageText(doc, p) { const pg = await doc.getPage(p); return { pg, pt: buildPageText(await pg.getTextContent()) }; }
const QUOTE = 'quick brown';

test('anchor has page, user-space quads and the quoted text', async () => {
  const doc = await open('fixtures/text.pdf'); const { pt } = await pageText(doc, 1);
  const s = pt.text.indexOf(QUOTE);
  const a = anchorFromRange(0, pt, s, s + QUOTE.length, { measure });
  assert.equal(a.pageIndex, 0); assert.equal(a.quote, QUOTE); assert.equal(a.quads.length, 1);
  const [x1, y1, x2, y2, x3, y3, x4, y4] = a.quads[0];
  // user space: 14 pt line at baseline 680, starts right of x=72
  assert.ok(x1 > 72 && x2 > x1 && Math.abs(y1 - y2) < 1e-9 && y1 > 680 && y3 < 680 && x3 === x1 && x4 === x2);
  assert.equal(a.prefix.endsWith('The '), true);
  const ann = quadsToPdfAnnotation(a.quads); assert.equal(ann.QuadPoints.length, 8);
});

test('multi-line selection yields one quad per line', async () => {
  const doc = await open('fixtures/text.pdf'); const { pt } = await pageText(doc, 1);
  const s = pt.text.indexOf('lazy dog'), e = pt.text.indexOf('separate') + 'separate'.length;
  const a = anchorFromRange(0, pt, s, e, { measure });
  assert.equal(a.quads.length, 2); assert.ok(a.quote.includes('\n') || a.quote.includes('SaveSphere'));
});

// Ground truth from a render by mutool (independent of pdf.js): word ink extents in USER space.
async function inkWords(file, pg, scale, extraRotation, totalRotation) {
  const dpi = 72 * scale; const out = `out/render/anchor-${file.replace(/\W/g, '_')}-${scale}-${totalRotation}.png`;
  const r = sh('mutool', 'draw', '-r', String(dpi), '-R', String(extraRotation), '-o', out, file, String(pg.pageNumber));
  assert.equal(r.status, 0, r.stderr);
  const im = await loadImage(out); const c = createCanvas(im.width, im.height); const g = c.getContext('2d'); g.drawImage(im, 0, 0);
  const d = g.getImageData(0, 0, im.width, im.height).data;
  const vp = pg.getViewport({ scale, rotation: totalRotation });
  assert.ok(Math.abs(vp.width - im.width) <= 1 && Math.abs(vp.height - im.height) <= 1, `viewport ${vp.width}x${vp.height} vs image ${im.width}x${im.height}`);
  const ink = []; // user-space points of dark pixels
  for (let y = 0; y < im.height; y++) for (let x = 0; x < im.width; x++) if (d[(y * im.width + x) * 4] < 110) ink.push(vp.convertToPdfPoint(x + 0.5, y + 0.5));
  return { vp, ink, d, im };
}
/** x-extent (user space) of the ink words of the baseline-680 line; returns [{x1,x2}] words separated by gaps > 2.5 pt */
function lineWords(ink, y1, y2) {
  const xs = ink.filter(([x, y]) => y >= y1 && y <= y2).map(([x]) => x).sort((a, b) => a - b);
  const words = []; let cur = null;
  for (const x of xs) { if (cur && x - cur.x2 <= 2.5) cur.x2 = x; else { cur = { x1: x, x2: x }; words.push(cur); } }
  return words;
}

for (const [file, pageNo] of [['fixtures/text.pdf', 1], ['fixtures/rotated.pdf', 2]]) {
  for (const scale of [2, 3]) for (const extra of [0, 90, 180, 270]) {
    test(`quad stays on "${QUOTE}" in a render: ${file} p${pageNo} scale ${scale} extra rotation ${extra}`, async () => {
      const doc = await open(file); const { pg, pt } = await pageText(doc, pageNo);
      const s = pt.text.indexOf(QUOTE);
      const a = anchorFromRange(pageNo - 1, pt, s, s + QUOTE.length, { measure });
      const total = (pg.rotate + extra) % 360;
      const { vp, ink } = await inkWords(file, pg, scale, extra, total);
      const words = lineWords(ink, 680 - 3, 680 + 11); // "The quick brown fox jumps ..."
      const truth = { x1: words[1].x1, x2: words[2].x2 }; // quick .. brown
      const q = a.quads[0];
      // the quad passes through the viewport and back: its viewport box must hold exactly this ink
      const vq = quadsToViewport(a.quads, vp)[0];
      assert.ok(vq.every(Number.isFinite));
      const dx1 = Math.abs(q[0] - truth.x1), dx2 = Math.abs(q[2] - truth.x2);
      assert.ok(dx1 < 3 && dx2 < 3, `edge error ${dx1.toFixed(2)} / ${dx2.toFixed(2)} pt (quad ${q[0].toFixed(1)}..${q[2].toFixed(1)}, ink ${truth.x1.toFixed(1)}..${truth.x2.toFixed(1)})`);
      // and the rotated page really was rotated: viewport size swaps for 90/270
      const swapped = total % 180 === 90; assert.equal(Math.round(vp.width) === Math.round(792 * scale), swapped);
      globalThis.__anchorErrors = (globalThis.__anchorErrors ?? []).concat([[file, pageNo, scale, extra, +dx1.toFixed(2), +dx2.toFixed(2)]]);
    });
  }
}

test('survives a re-render: a freshly loaded document re-resolves the same quads exactly', async () => {
  const d1 = await open('fixtures/text.pdf'); const { pt: pt1 } = await pageText(d1, 1);
  const s = pt1.text.indexOf(QUOTE); const a = anchorFromRange(0, pt1, s, s + QUOTE.length, { measure });
  const stored = JSON.parse(JSON.stringify(a));
  const d2 = await open('fixtures/text-objstm.pdf'); const { pt: pt2 } = await pageText(d2, 1); // same content, different file structure
  const r = resolveAnchor(stored, pt2, { measure });
  assert.equal(r.status, 'exact'); assert.deepEqual(r.quads, stored.quads);
});

test('survives a different item split (extraction changed) without losing the text', async () => {
  const doc = await open('fixtures/text.pdf'); const pg = await doc.getPage(1); const tc = await pg.getTextContent();
  const pt = buildPageText(tc); const s = pt.text.indexOf(QUOTE); const a = anchorFromRange(0, pt, s, s + QUOTE.length, { measure });
  // split the line item in two at "brown" (what another extractor or a font change could do)
  const items = []; for (const it of tc.items) {
    if (it.str.startsWith('The quick')) { const k = it.str.indexOf('brown'); const w1 = it.width * (measure(it.str.slice(0, k), it) / measure(it.str, it));
      items.push({ ...it, str: it.str.slice(0, k), width: w1, hasEOL: false }, { ...it, str: it.str.slice(k), width: it.width - w1, transform: [...it.transform.slice(0, 4), it.transform[4] + w1, it.transform[5]] }); }
    else items.push(it); }
  const pt2 = buildPageText({ items, styles: tc.styles });
  const r = resolveAnchor(a, pt2, { measure });
  assert.equal(r.status, 'exact');
});

test('content moved: relocated by quote + prefix/suffix; vanished: lost; repeated text: ambiguous without context', async () => {
  const doc = await open('fixtures/text.pdf'); const pg = await doc.getPage(1); const tc = await pg.getTextContent();
  const pt = buildPageText(tc); const s = pt.text.indexOf('lazy dog'); const a = anchorFromRange(0, pt, s, s + 8, { measure });
  const shifted = { items: tc.items.map((it) => ({ ...it, transform: [...it.transform.slice(0, 5), it.transform[5] - 100] })), styles: tc.styles };
  const r = resolveAnchor(a, buildPageText(shifted), { measure });
  assert.equal(r.status, 'relocated'); assert.ok(Math.abs(r.quads[0][1] - (a.quads[0][1] - 100)) < 1e-9);
  const gone = { items: tc.items.map((it) => ({ ...it, str: it.str.replace('lazy dog', 'idle cat') })), styles: tc.styles };
  assert.equal(resolveAnchor(a, buildPageText(gone), { measure }).status, 'lost');
  // the word "the" occurs twice on page 1 ("the lazy dog", "the original bytes", "the rest"): context disambiguates
  const t = pt.text.indexOf(' the original') + 1; const a2 = anchorFromRange(0, pt, t, t + 3, { measure });
  const r2 = resolveAnchor(a2, buildPageText(shifted), { measure }); assert.equal(r2.status, 'relocated');
  assert.ok(Math.abs(r2.quads[0][1] - (a2.quads[0][1] - 100)) < 1e-9);
});

test('charsInQuads recovers the selection from stored quads (page order, rotated page too)', async () => {
  for (const [f, p] of [['fixtures/text.pdf', 1], ['fixtures/rotated.pdf', 2]]) {
    const doc = await open(f); const { pt } = await pageText(doc, p);
    const s = pt.text.indexOf(QUOTE); const a = anchorFromRange(p - 1, pt, s, s + QUOTE.length, { measure });
    const r = charsInQuads(pt, a.quads, measure); assert.deepEqual(r, [s, s + QUOTE.length]);
  }
});

test.after(() => { console.log('ANCHOR_EDGE_ERRORS [file,page,scale,extraRot,leftPt,rightPt]'); const e = globalThis.__anchorErrors ?? []; console.log('max left/right error pt:', Math.max(...e.map((x) => x[4])), Math.max(...e.map((x) => x[5])), 'cases', e.length); });
