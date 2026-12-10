// Fixtures for the render spike: scanned-style PDFs (a corpus page as a full-page JPEG, what a scanner app exports) at Letter, A4, A3 and A0.
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { buildPdf } from './pdfkit.mjs';
mkdirSync('pdf-render', { recursive: true });
const src = await loadImage(readFileSync('corpus/printed/printed-arial-11pt.png'));
async function scan(wPt, hPt, name, dpi = 300) {
  const pw = Math.round(wPt / 72 * dpi), ph = Math.round(hPt / 72 * dpi);
  const c = createCanvas(pw, ph); const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, pw, ph);
  const k = Math.min(pw / src.width, ph / src.height); g.drawImage(src, 0, 0, src.width * k, src.height * k);
  const jpeg = c.toBuffer('image/jpeg', 80);
  const pdf = buildPdf([{ w: wPt, h: hPt, content: `q ${wPt} 0 0 ${hPt} 0 0 cm /Im1 Do Q\n`, images: { Im1: { jpeg, w: pw, h: ph } } }]);
  writeFileSync(`pdf-render/${name}.pdf`, pdf); console.log(name, pw + 'x' + ph, (pdf.length / 1048576).toFixed(2), 'MiB');
}
await scan(612, 792, 'scan-letter-300');
await scan(595, 842, 'scan-a4-300');
await scan(842, 1191, 'scan-a3-300');
await scan(2384, 3370, 'scan-a0-150', 150); // an A0 sheet scanned at 150 DPI: 139 MP at 300 DPI when rendered
