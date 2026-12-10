import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { PDFDocument } from '@cantoo/pdf-lib';
import { writeAnnotations, flatten, SUPPORTED } from './lib/pdflib-writer.mjs';
import { lineBox, quadOf, rectOf } from './lib/geom.mjs';

const read = (f) => new Uint8Array(readFileSync(f));
const sha = (b) => createHash('sha256').update(b).digest('hex');
const dockerOk = spawnSync('docker', ['image', 'inspect', 'ss4-pdftools']).status === 0;
const subtypes = async (bytes, pw) => { const d = await pdfjs.getDocument({ data: new Uint8Array(bytes), password: pw, verbosity: 0 }).promise; const out = []; for (let p = 1; p <= d.numPages; p++) out.push(...(await (await d.getPage(p)).getAnnotations()).map((a) => `${p}:${a.subtype}${a.hasAppearance ? '+AP' : ''}`)); return out; };
const b0 = lineBox(0), b1 = lineBox(1), b2 = lineBox(2);
const six = (pg = 0) => [
  { page: pg, type: 'Highlight', color: [255, 235, 59], opacity: 0.5, quads: quadOf(b0), rect: rectOf(b0), popup: { contents: 'c', rect: [400, 600, 500, 650] } },
  { page: pg, type: 'Underline', color: [0, 0, 255], quads: quadOf(b1), rect: rectOf(b1, 1) },
  { page: pg, type: 'StrikeOut', color: [255, 0, 0], quads: quadOf(b2), rect: rectOf(b2, 1) },
  { page: pg, type: 'Ink', color: [200, 0, 0], width: 3, strokes: [[100, 500, 150, 540, 200, 480]], rect: [95, 475, 205, 545] },
  { page: pg, type: 'Text', rect: [400, 600, 420, 620], contents: 'note', color: [255, 235, 59], popup: { contents: 'note', rect: [430, 560, 560, 620] } },
  { page: pg, type: 'FreeText', color: [0, 0, 0], fontSize: 12, contents: 'Typed text box', rect: [72, 400, 300, 440] },
];

for (const f of ['text', 'multipage', 'rotated', 'scanned', 'text-objstm', 'text-linearized']) {
  test(`B writes all six types as an incremental update: ${f}`, async () => {
    const input = read(`fixtures/${f}.pdf`); const before = sha(input);
    const pg = f === 'multipage' ? 4 : f === 'rotated' ? 1 : 0;
    const out = await writeAnnotations(input, six(pg), { date: new Date('2026-12-10T12:00:00Z') });
    assert.equal(sha(input), before, 'input bytes untouched in memory');
    assert.ok(Buffer.from(out.subarray(0, input.length)).equals(Buffer.from(input)), 'original is a byte prefix');
    const st = await subtypes(out);
    for (const t of SUPPORTED) assert.ok(st.includes(`${pg + 1}:${t}+AP`), `${t} found with an appearance stream: ${st}`);
    if (dockerOk) { const q = spawnSync('sh', ['tools/pdftools.sh', 'qpdf', '--check', `fixtures/${f}.pdf`]); assert.equal(q.status, 0); }
  });
}

test('A (pdf.js saveDocument) cannot write Underline, StrikeOut or a standalone Text note', async () => {
  const T = pdfjs.AnnotationEditorType;
  const input = read('fixtures/text.pdf');
  const task = pdfjs.getDocument({ data: input.slice(), verbosity: 0 }); const doc = await task.promise;
  const base = { pageIndex: 0, rotation: 0, user: 'DUDE' };
  doc.annotationStorage.setValue('pdfjs_internal_editor_0', { ...base, annotationType: T.HIGHLIGHT, color: [255, 235, 59], opacity: 0.5, thickness: 0, quadPoints: quadOf(b0), outlines: [[b0.x1, b0.y2, b0.x2, b0.y2, b0.x2, b0.y1, b0.x1, b0.y1]], rect: rectOf(b0) });
  doc.annotationStorage.setValue('pdfjs_internal_editor_1', { ...base, annotationType: 'Underline', color: [0, 0, 255], quadPoints: quadOf(b1), rect: rectOf(b1) });
  doc.annotationStorage.setValue('pdfjs_internal_editor_2', { ...base, annotationType: 'StrikeOut', color: [255, 0, 0], quadPoints: quadOf(b2), rect: rectOf(b2) });
  doc.annotationStorage.setValue('pdfjs_internal_editor_3', { ...base, annotationType: 'Text', rect: [400, 600, 420, 620], contents: 'n' });
  const out = await doc.saveDocument(); await task.destroy();
  assert.ok(Buffer.from(out.subarray(0, input.length)).equals(Buffer.from(input)));
  assert.deepEqual(await subtypes(out), ['1:Highlight+AP']);
});

test('B on an encrypted PDF corrupts the increment (trailer loses /Encrypt): the product must refuse before calling it', async () => {
  const input = read('fixtures/encrypted.pdf');
  // detection that works without a password
  const probe = await PDFDocument.load(input, { ignoreEncryption: true, updateMetadata: false });
  assert.equal(probe.isEncrypted, true);
  // pdf.js refuses cleanly without a password (PasswordException) - the refusal path of PD-227
  await assert.rejects(pdfjs.getDocument({ data: input.slice(), verbosity: 0 }).promise, (e) => e.name === 'PasswordException');
  if (dockerOk) {
    const out = await writeAnnotations(input, six(0).slice(3, 4), { password: 'userpw' });
    const { writeFileSync } = await import('node:fs'); writeFileSync('out/enc-b-test.pdf', out);
    const q = spawnSync('sh', ['tools/pdftools.sh', 'qpdf', '--password=userpw', '--check', 'out/enc-b-test.pdf'], { encoding: 'utf8' });
    assert.notEqual(q.status, 0, 'qpdf reports errors for B on an encrypted file');
  }
});

test('flatten burns appearance streams into the page content and removes the annotations', async () => {
  const input = read('fixtures/text.pdf');
  const ann = await writeAnnotations(input, six(0), { date: new Date('2026-12-10T12:00:00Z') });
  const { bytes, burned } = await flatten(ann);
  assert.equal(burned, 6); // popups carry no appearance and are dropped with /Annots
  assert.deepEqual(await subtypes(bytes), []);
  const d = await pdfjs.getDocument({ data: new Uint8Array(bytes), verbosity: 0 }).promise;
  const text = (await (await d.getPage(1)).getTextContent()).items.map((i) => i.str).join('');
  assert.ok(text.includes('quick brown fox'));
});
