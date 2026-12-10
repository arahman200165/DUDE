import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { writeAnnotations, flatten } from './lib/pdflib-writer.mjs';
import { lineBox, quadOf, rectOf } from './lib/geom.mjs';

const [, , inFile = 'fixtures/text.pdf', outFile = 'out/b-pdflib.pdf', password] = process.argv;
const data = new Uint8Array(readFileSync(inFile));
const b0 = lineBox(0), b1 = lineBox(1), b2 = lineBox(2);
const annots = [
  { page: 0, type: 'Highlight', color: [255, 235, 59], opacity: 0.5, quads: quadOf(b0), rect: rectOf(b0), popup: { contents: 'Highlight comment (popup)', rect: [b0.x2 + 10, b0.y1, b0.x2 + 210, b0.y2 + 60] } },
  { page: 0, type: 'Underline', color: [0, 0, 255], quads: quadOf(b1), rect: rectOf(b1, 1) },
  { page: 0, type: 'StrikeOut', color: [255, 0, 0], quads: quadOf(b2), rect: rectOf(b2, 1) },
  { page: 0, type: 'Ink', color: [200, 0, 0], width: 3, strokes: [[100, 500, 150, 540, 200, 480, 260, 540, 320, 500]], rect: [95, 475, 325, 545] },
  { page: 0, type: 'Text', rect: [400, 600, 420, 620], contents: 'Sticky note comment', color: [255, 235, 59], popup: { contents: 'Sticky note comment', rect: [430, 560, 630, 620] } },
  { page: 0, type: 'FreeText', color: [0, 0, 0], fontSize: 12, contents: 'Typed text box\nsecond line', rect: [72, 400, 300, 440] },
];
const t0 = performance.now();
const out = await writeAnnotations(data, annots, { date: new Date('2026-12-10T12:00:00Z') });
console.log('write ms', Math.round(performance.now() - t0));
writeFileSync(outFile, out);
console.log('wrote', outFile, out.length, 'bytes (input', data.length, ')');
console.log('prefix:', Buffer.from(out.subarray(0, data.length)).equals(Buffer.from(data)));
