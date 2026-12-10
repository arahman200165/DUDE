// A 500-page, ~50 MB test PDF (xref at the end, no linearization) + a linearized copy made with qpdf.
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { createCanvas } from '@napi-rs/canvas';
import { writeFileSync } from 'node:fs';
const PAGES = 500, TARGET = 50 * 1024 * 1024;
// variants of a noisy image (noise keeps JPEG big)
function variant(seed) {
  const c = createCanvas(900, 900), g = c.getContext('2d');
  const img = g.createImageData(900, 900); let s = seed * 2654435761 >>> 0;
  for (let i = 0; i < img.data.length; i += 4) { s = (s * 1664525 + 1013904223) >>> 0; const v = (s >>> 24); img.data[i] = v; img.data[i + 1] = (v * 3) & 255; img.data[i + 2] = 255 - v; img.data[i + 3] = 255; }
  g.putImageData(img, 0, 0);
  return c.toBuffer('image/jpeg', 15); 
}
const variants = Array.from({ length: 16 }, (_, i) => variant(i + 1));
const avg = variants.reduce((a, b) => a + b.length, 0) / variants.length;
console.log('avg jpeg', Math.round(avg));
const doc = await PDFDocument.create(); doc.setTitle('DUDE spike 500 pages');
const font = await doc.embedFont(StandardFonts.Helvetica);
const need = Math.round(TARGET / PAGES);
for (let p = 1; p <= PAGES; p++) {
  const page = doc.addPage([612, 792]);
  page.drawText(`Page ${p} of ${PAGES}`, { x: 72, y: 720, size: 24, font });
  page.drawText('The quick brown fox jumps over the lazy dog.', { x: 72, y: 680, size: 14, font });
  page.drawText(`Marker ${String(p).padStart(4, '0')} zebra`, { x: 72, y: 650, size: 14, font });
  const img = await doc.embedJpg(variants[p % variants.length]);
  page.drawImage(img, { x: 72, y: 100, width: 468, height: 468 });
}
const bytes = await doc.save({ useObjectStreams: false });
writeFileSync('out/big/big500.pdf', bytes);
console.log('big500.pdf', bytes.length, 'bytes', (bytes.length / 1048576).toFixed(1), 'MiB');
