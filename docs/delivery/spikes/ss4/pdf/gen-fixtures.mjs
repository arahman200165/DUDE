// Builds the test PDF set with the ORIGINAL pdf-lib (fixtures only; the export candidates are tested separately).
import { PDFDocument, StandardFonts, rgb, degrees } from 'pdf-lib';
import { createCanvas } from '@napi-rs/canvas';
import { writeFileSync, mkdirSync } from 'node:fs';

mkdirSync('fixtures', { recursive: true });
const LINES = [
  'The quick brown fox jumps over the lazy dog.',
  'SaveSphere keeps annotations separate from the original bytes.',
  'Highlight this sentence, underline that one, strike out the rest.',
];

async function textPdf(name, pages, rotateSecond) {
  const doc = await PDFDocument.create();
  doc.setTitle('DUDE spike ' + name);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let p = 0; p < pages; p++) {
    const page = doc.addPage([612, 792]);
    page.drawText(`Page ${p + 1} of ${pages}`, { x: 72, y: 720, size: 24, font, color: rgb(0, 0, 0) });
    LINES.forEach((l, i) => page.drawText(l, { x: 72, y: 680 - i * 30, size: 14, font }));
    if (rotateSecond && p === 1) page.setRotation(degrees(90));
  }
  writeFileSync(`fixtures/${name}.pdf`, await doc.save({ useObjectStreams: false }));
}

await textPdf('text', 1);
await textPdf('multipage', 12);
await textPdf('rotated', 2, true);

// scanned: a JPEG of rendered text, no text layer
{
  const c = createCanvas(1224, 1584); // 612x792 pt at 2x
  const g = c.getContext('2d');
  g.fillStyle = '#f4f1e8'; g.fillRect(0, 0, c.width, c.height);
  g.fillStyle = '#222'; g.font = '48px sans-serif';
  g.fillText('Scanned page: no text layer', 140, 200);
  LINES.forEach((l, i) => { g.font = '30px serif'; g.fillText(l, 140, 300 + i * 60); });
  const jpg = c.toBuffer('image/jpeg', 80);
  const doc = await PDFDocument.create();
  const img = await doc.embedJpg(jpg);
  const page = doc.addPage([612, 792]);
  page.drawImage(img, { x: 0, y: 0, width: 612, height: 792 });
  writeFileSync('fixtures/scanned.pdf', await doc.save({ useObjectStreams: false }));
}
console.log('fixtures written');
