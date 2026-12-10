// Known geometry of fixtures/text.pdf (see gen-fixtures.mjs): 612x792, 14 pt Helvetica lines at x=72, baseline 680-30*i.
import { PDFDocument, StandardFonts } from 'pdf-lib';
export const LINES = [
  'The quick brown fox jumps over the lazy dog.',
  'SaveSphere keeps annotations separate from the original bytes.',
  'Highlight this sentence, underline that one, strike out the rest.',
];
const doc = await PDFDocument.create();
const font = await doc.embedFont(StandardFonts.Helvetica);
export function lineBox(i, text = LINES[i]) {
  const w = font.widthOfTextAtSize(text, 14);
  const base = 680 - 30 * i;
  return { x1: 72, x2: 72 + w, y1: base - 3, y2: base + 11 };
}
// quad in the Acrobat order: TL, TR, BL, BR
export const quadOf = (b) => [b.x1, b.y2, b.x2, b.y2, b.x1, b.y1, b.x2, b.y1];
export const rectOf = (b, pad = 0) => [b.x1 - pad, b.y1 - pad, b.x2 + pad, b.y2 + pad];
