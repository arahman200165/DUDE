import { deflateSync } from 'node:zlib';

/**
 * Spec kit (never imported by production code): hand-written minimal PDFs (32-SS3, Milestone 917). One object per page content, a standard-14 Helvetica font (no embedding), a classic xref table
 * with exact byte offsets and, optionally, an Info dictionary. A page with `text` has a text layer; a page with `image` draws a 1x1 image XObject and has NO text (what a scan or a handwritten note exports);
 * a page with neither is blank.
 */
export interface FixturePdfPage {
  /** One string per line, drawn with Helvetica. */
  text?: string[];
  /** Draw an image only (no text layer). */
  image?: boolean;
}

export interface FixturePdfOptions {
  pages: FixturePdfPage[];
  title?: string;
  /** `D:...` PDF dates, written as given. */
  creationDate?: string;
  modDate?: string;
  /** Compress each content stream with Flate. */
  flate?: boolean;
}

const latin1 = (text: string): Buffer => Buffer.from(text, 'latin1');
const escapePdfString = (text: string): string => text.replace(/[\\()]/g, (ch) => `\\${ch}`).replace(/[^\x20-\x7e]/g, '?');

/** Builds the PDF as bytes. */
export function buildFixturePdf(options: FixturePdfOptions): Buffer {
  const objects: Buffer[] = [];
  const add = (body: Buffer | string): number => { objects.push(typeof body === 'string' ? latin1(body) : body); return objects.length; };
  const stream = (dict: string, data: Buffer): Buffer => Buffer.concat([latin1(`<< ${dict} /Length ${data.length} >>\nstream\n`), data, latin1('\nendstream')]);

  const catalog = add('');
  const pagesRoot = add('');
  const font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const image = add(stream('/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8', Buffer.from([0x80])));
  const pageIds: number[] = [];
  for (const page of options.pages) {
    let content = '';
    if (page.text !== undefined && page.text.length > 0) {
      content += `BT /F1 12 Tf 14 TL 72 720 Td ${page.text.map((line) => `(${escapePdfString(line)}) Tj T*`).join(' ')} ET\n`;
    }
    if (page.image === true) content += 'q 200 0 0 200 72 400 cm /Im1 Do Q\n';
    if (content.length === 0) content = '0.9 g 72 72 100 100 re f\n';
    const raw = latin1(content);
    const contentId = options.flate === true ? add(stream('/Filter /FlateDecode', deflateSync(raw))) : add(stream('', raw));
    pageIds.push(add(`<< /Type /Page /Parent ${pagesRoot} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> /XObject << /Im1 ${image} 0 R >> >> /Contents ${contentId} 0 R >>`));
  }
  objects[catalog - 1] = latin1(`<< /Type /Catalog /Pages ${pagesRoot} 0 R >>`);
  objects[pagesRoot - 1] = latin1(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`);
  let info = 0;
  if (options.title !== undefined || options.creationDate !== undefined || options.modDate !== undefined) {
    const fields: string[] = [];
    if (options.title !== undefined) fields.push(`/Title (${escapePdfString(options.title)})`);
    if (options.creationDate !== undefined) fields.push(`/CreationDate (${options.creationDate})`);
    if (options.modDate !== undefined) fields.push(`/ModDate (${options.modDate})`);
    info = add(`<< ${fields.join(' ')} >>`);
  }
  return assemble(objects, catalog, info);
}

/** Writes objects (1-based) as a complete PDF with a classic cross-reference table. */
export function assemble(objects: Buffer[], root: number, info = 0): Buffer {
  const parts: Buffer[] = [latin1('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n')];
  const offsets: number[] = [];
  let length = parts[0]!.length;
  objects.forEach((body, index) => {
    offsets.push(length);
    const chunk = Buffer.concat([latin1(`${index + 1} 0 obj\n`), body, latin1('\nendobj\n')]);
    parts.push(chunk);
    length += chunk.length;
  });
  const xref = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`, ...offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`)].join('');
  parts.push(latin1(`${xref}trailer\n<< /Size ${objects.length + 1} /Root ${root} 0 R${info === 0 ? '' : ` /Info ${info} 0 R`} >>\nstartxref\n${length}\n%%EOF\n`));
  return Buffer.concat(parts);
}

/**
 * A PDF whose one content stream inflates to `inflatedBytes` of NUL bytes (PDF whitespace), a few kilobytes on disk: the classic decompression bomb.
 */
export function buildFlateBombPdf(inflatedBytes: number): Buffer {
  const data = deflateSync(Buffer.alloc(inflatedBytes), { level: 9 });
  const objects: Buffer[] = [];
  const add = (body: Buffer | string): number => { objects.push(typeof body === 'string' ? latin1(body) : body); return objects.length; };
  const catalog = add('');
  const pagesRoot = add('');
  const contentId = add(Buffer.concat([latin1(`<< /Filter /FlateDecode /Length ${data.length} >>\nstream\n`), data, latin1('\nendstream')]));
  const page = add(`<< /Type /Page /Parent ${pagesRoot} 0 R /MediaBox [0 0 612 792] /Contents ${contentId} 0 R >>`);
  objects[catalog - 1] = latin1(`<< /Type /Catalog /Pages ${pagesRoot} 0 R >>`);
  objects[pagesRoot - 1] = latin1(`<< /Type /Pages /Kids [${page} 0 R] /Count 1 >>`);
  return assemble(objects, catalog);
}

/** A PDF whose page tree holds `count` real (blank) pages, or, with `declared`, only one page and a /Count that says `declared` (pdfjs does not trust the count). */
export function buildManyPagesPdf(count: number, declared = count): Buffer {
  const objects: Buffer[] = [];
  const add = (body: Buffer | string): number => { objects.push(typeof body === 'string' ? latin1(body) : body); return objects.length; };
  const catalog = add('');
  const pagesRoot = add('');
  const pages: number[] = [];
  for (let i = 0; i < (declared === count ? count : 1); i += 1) pages.push(add(`<< /Type /Page /Parent ${pagesRoot} 0 R /MediaBox [0 0 612 792] >>`));
  objects[catalog - 1] = latin1(`<< /Type /Catalog /Pages ${pagesRoot} 0 R >>`);
  objects[pagesRoot - 1] = latin1(`<< /Type /Pages /Kids [${pages.map((id) => `${id} 0 R`).join(' ')}] /Count ${declared} >>`);
  return assemble(objects, catalog);
}
