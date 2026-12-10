// Files for the owner's Acrobat Reader / Edge / Samsung Notes pass (OWED-LIVE-PASS).
import { readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { writeAnnotations, flatten } from './lib/pdflib-writer.mjs';
import { lineBox, quadOf, rectOf } from './lib/geom.mjs';
const b0 = lineBox(0), b1 = lineBox(1), b2 = lineBox(2);
const six = (pg) => [
  { page: pg, type: 'Highlight', color: [255, 235, 59], opacity: 0.5, quads: quadOf(b0), rect: rectOf(b0), popup: { contents: 'Comment on the highlight', rect: [b0.x2 + 10, b0.y1, b0.x2 + 210, b0.y2 + 60] } },
  { page: pg, type: 'Underline', color: [0, 0, 255], quads: quadOf(b1), rect: rectOf(b1, 1) },
  { page: pg, type: 'StrikeOut', color: [255, 0, 0], quads: quadOf(b2), rect: rectOf(b2, 1) },
  { page: pg, type: 'Ink', color: [200, 0, 0], width: 3, strokes: [[100, 500, 150, 540, 200, 480, 260, 540, 320, 500]], rect: [95, 475, 325, 545] },
  { page: pg, type: 'Text', rect: [400, 600, 420, 620], contents: 'Sticky note comment', color: [255, 235, 59], popup: { contents: 'Sticky note comment', rect: [430, 560, 560, 620] } },
  { page: pg, type: 'FreeText', color: [0, 0, 0], fontSize: 12, contents: 'Typed text box\nsecond line', rect: [72, 400, 300, 440] },
];
const d = new Date('2026-12-10T12:00:00Z');
copyFileSync('fixtures/text.pdf', 'out/owner/1-original-text.pdf');
const ann = await writeAnnotations(new Uint8Array(readFileSync('fixtures/text.pdf')), six(0), { date: d });
writeFileSync('out/owner/2-annotated-incremental-pdflib.pdf', ann);
writeFileSync('out/owner/3-flattened-pdflib.pdf', (await flatten(ann)).bytes);
writeFileSync('out/owner/4-annotated-rotated-page2-pdflib.pdf', await writeAnnotations(new Uint8Array(readFileSync('fixtures/rotated.pdf')), six(1), { date: d }));
copyFileSync('out/a-pdfjs.pdf', 'out/owner/5-annotated-pdfjs-3-of-6-types.pdf');
