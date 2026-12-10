// Minimal PDF writer for the spike (classic xref, no compression unless asked). Objects are 1-based Buffers.
const latin1 = (s) => Buffer.from(s, 'latin1');
export class Pdf {
  constructor() { this.objs = []; }
  add(body) { this.objs.push(typeof body === 'string' ? latin1(body) : body); return this.objs.length; }
  set(id, body) { this.objs[id - 1] = typeof body === 'string' ? latin1(body) : body; }
  stream(dict, data) { return Buffer.concat([latin1(`<< ${dict} /Length ${data.length} >>\nstream\n`), data, latin1('\nendstream')]); }
  build(root, info = 0) {
    const parts = [latin1('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n')]; const offs = []; let len = parts[0].length;
    this.objs.forEach((b, i) => { offs.push(len); const c = Buffer.concat([latin1(`${i + 1} 0 obj\n`), b, latin1('\nendobj\n')]); parts.push(c); len += c.length; });
    const xref = `xref\n0 ${this.objs.length + 1}\n0000000000 65535 f \n` + offs.map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('');
    parts.push(latin1(`${xref}trailer\n<< /Size ${this.objs.length + 1} /Root ${root} 0 R${info ? ` /Info ${info} 0 R` : ''} >>\nstartxref\n${len}\n%%EOF\n`));
    return Buffer.concat(parts);
  }
}
/** pages: [{w,h (points), content: string, images?: {name: {jpeg:Buffer,w,h} }}] */
export function buildPdf(pages) {
  const p = new Pdf(); const cat = p.add(''); const root = p.add(''); const font = p.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const ids = [];
  for (const pg of pages) {
    const xo = []; for (const [name, im] of Object.entries(pg.images ?? {})) {
      const id = p.add(p.stream(`/Type /XObject /Subtype /Image /Width ${im.w} /Height ${im.h} /ColorSpace ${im.gray ? '/DeviceGray' : '/DeviceRGB'} /BitsPerComponent 8 /Filter /DCTDecode`, im.jpeg)); xo.push(`/${name} ${id} 0 R`);
    }
    const c = p.add(p.stream('', latin1(pg.content)));
    ids.push(p.add(`<< /Type /Page /Parent ${root} 0 R /MediaBox [0 0 ${pg.w} ${pg.h}] /Resources << /Font << /F1 ${font} 0 R >> /XObject << ${xo.join(' ')} >> >> /Contents ${c} 0 R >>`));
  }
  p.set(cat, `<< /Type /Catalog /Pages ${root} 0 R >>`); p.set(root, `<< /Type /Pages /Kids [${ids.map(i => i + ' 0 R').join(' ')}] /Count ${ids.length} >>`);
  return p.build(cat);
}
