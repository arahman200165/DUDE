// Candidate A: pdfjs-dist saveDocument() with annotationStorage, from Node, no DOM.
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { readFileSync, writeFileSync } from 'node:fs';
import { lineBox, quadOf, rectOf } from './lib/geom.mjs';

const [, , inFile = 'fixtures/text.pdf', outFile = 'out/a-pdfjs.pdf', password] = process.argv;
const data = new Uint8Array(readFileSync(inFile));
const task = pdfjs.getDocument({ data: data.slice(), password, verbosity: 0, isEvalSupported: false });
const doc = await task.promise;
const st = doc.annotationStorage;
const T = pdfjs.AnnotationEditorType;
console.log('AnnotationEditorType', JSON.stringify(T));

const base = { pageIndex: 0, rotation: 0, user: 'DUDE', date: new Date('2026-12-10T12:00:00Z') };
const attempts = {};
function put(name, value) { try { st.setValue(`pdfjs_internal_editor_${Object.keys(attempts).length}`, value); attempts[name] = 'set'; } catch (e) { attempts[name] = 'setValue threw ' + e.message; } }

{ // Highlight (line 0) with a comment popup
  const b = lineBox(0);
  put('Highlight', { ...base, annotationType: T.HIGHLIGHT, color: [255, 235, 59], opacity: 0.5, thickness: 0,
    quadPoints: quadOf(b), outlines: [quadOf(b).slice(0, 2).concat(quadOf(b).slice(2, 4), quadOf(b).slice(6, 8), quadOf(b).slice(4, 6))],
    rect: rectOf(b), popup: { contents: 'Highlight comment (popup)', rect: [b.x2 + 10, b.y1, b.x2 + 210, b.y2 + 60], deleted: false } });
}
// Underline and StrikeOut: there is no editor type. Try a made-up one to record what happens.
put('Underline', { ...base, annotationType: 'Underline', color: [0, 0, 255], opacity: 1, quadPoints: quadOf(lineBox(1)), rect: rectOf(lineBox(1)) });
put('StrikeOut', { ...base, annotationType: 'StrikeOut', color: [255, 0, 0], opacity: 1, quadPoints: quadOf(lineBox(2)), rect: rectOf(lineBox(2)) });
put('Text', { ...base, annotationType: 'Text', rect: [400, 600, 420, 620], contents: 'Sticky note' });
{ // Ink
  const pts = [100, 500, 150, 540, 200, 480, 260, 540, 320, 500];
  const line = [pts[0], pts[1], pts[0], pts[1], pts[0], pts[1]];
  for (let i = 2; i < pts.length; i += 2) line.push(NaN, NaN, NaN, NaN, pts[i], pts[i + 1]);
  put('Ink', { ...base, annotationType: T.INK, color: [200, 0, 0], opacity: 1, thickness: 3,
    paths: { lines: [line], points: [pts] }, rect: [95, 475, 325, 545] });
}
put('FreeText', { ...base, annotationType: T.FREETEXT, color: [0, 0, 0], fontSize: 12, value: 'Typed text box\nsecond line', rect: [72, 400, 300, 440] });

let out, err;
try { out = await doc.saveDocument(); } catch (e) { err = e; }
console.log('attempts', attempts);
if (err) { console.log('saveDocument ERROR', err.message); process.exit(1); }
writeFileSync(outFile, out);
console.log('wrote', outFile, out.length, 'bytes (input', data.length, ')');
const prefix = Buffer.from(out.subarray(0, data.length)).equals(Buffer.from(data));
console.log('original is byte-prefix of output:', prefix);
await task.destroy();
