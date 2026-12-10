// Candidate B: @cantoo/pdf-lib writing the six PD-227 annotation types, each WITH an appearance stream,
// as an incremental update; plus a flatten (burn the appearance streams into the page content).
import { PDFDocument, PDFDict, PDFName, PDFString, PDFHexString, PDFArray, PDFNumber, StandardFonts, PDFRef } from '@cantoo/pdf-lib';

const n = (v) => (Math.round(v * 1000) / 1000).toString();
const rgb01 = (c) => c.map((v) => v / 255);
const pdfDate = (d) => `D:${d.toISOString().replace(/[-:T]/g, '').slice(0, 14)}Z`;
// PDF text string: PDFDocEncoding when ASCII, else UTF-16BE with BOM
const textString = (s) => (/^[\x20-\x7e\n]*$/.test(s) ? PDFString.of(s) : PDFHexString.fromText(s));
const escapeLit = (s) => s.replace(/[\\()]/g, '\\$&');

export const SUPPORTED = ['Highlight', 'Underline', 'StrikeOut', 'Ink', 'Text', 'FreeText'];

/** @param {Uint8Array} bytes @param {Array<object>} annots @param {{password?:string,user?:string,date?:Date}} opts */
export async function writeAnnotations(bytes, annots, opts = {}) {
  const doc = await PDFDocument.load(bytes, { forIncrementalUpdate: true, updateMetadata: false, password: opts.password });
  const ctx = doc.context;
  const user = opts.user ?? 'DUDE';
  const date = opts.date ?? new Date();
  const helv = doc.embedStandardFont ? doc.embedStandardFont(StandardFonts.Helvetica) : null;
  const helvRef = (await helv).ref;

  const stream = (content, bbox, res, extra = {}) => ctx.register(ctx.stream(content, {
    Type: 'XObject', Subtype: 'Form', FormType: 1, BBox: bbox, Resources: res, ...extra,
  }));

  for (const a of annots) {
    const page = doc.getPage(a.page);
    const common = {
      Type: 'Annot', Subtype: a.type, Rect: a.rect, F: 4, T: PDFString.of(user),
      CreationDate: PDFString.of(pdfDate(date)), M: PDFString.of(pdfDate(date)),
    };
    if (a.contents) common.Contents = textString(a.contents);
    if (a.color) common.C = rgb01(a.color);
    let ap, extra = {}, popupRef;
    switch (a.type) {
      case 'Highlight': {
        const gs = ctx.obj({ Type: 'ExtGState', BM: 'Multiply', ca: a.opacity ?? 1 });
        let c = `${rgb01(a.color).map(n).join(' ')} rg\n`;
        for (let i = 0; i < a.quads.length; i += 8) { const q = a.quads.slice(i, i + 8); // TL TR BL BR -> clockwise
          c += `${n(q[0])} ${n(q[1])} m ${n(q[2])} ${n(q[3])} l ${n(q[6])} ${n(q[7])} l ${n(q[4])} ${n(q[5])} l h f\n`; }
        ap = stream('/GS0 gs\n' + c, a.rect, { ExtGState: { GS0: gs } });
        extra = { QuadPoints: a.quads, CA: a.opacity ?? 1 };
        break;
      }
      case 'Underline': case 'StrikeOut': {
        let c = `${rgb01(a.color).map(n).join(' ')} RG 1 w\n`;
        for (let i = 0; i < a.quads.length; i += 8) { const q = a.quads.slice(i, i + 8);
          const y = a.type === 'Underline' ? q[5] + 1 : (q[1] + q[5]) / 2; // bottom edge + 1 / mid-line
          c += `${n(q[4])} ${n(y)} m ${n(q[6])} ${n(y)} l S\n`; }
        ap = stream(c, a.rect, {});
        extra = { QuadPoints: a.quads };
        break;
      }
      case 'Ink': {
        let c = `${a.width} w 1 J 1 j ${rgb01(a.color).map(n).join(' ')} RG\n`;
        for (const s of a.strokes) { c += `${n(s[0])} ${n(s[1])} m `; for (let i = 2; i < s.length; i += 2) c += `${n(s[i])} ${n(s[i + 1])} l `; c += 'S\n'; }
        ap = stream(c, a.rect, {});
        extra = { InkList: a.strokes, BS: { W: a.width, S: 'S' } };
        break;
      }
      case 'Text': { // sticky note: 20x20 icon, Contents + popup
        const [x, y] = a.rect;
        const c = `1 0.92 0.23 rg ${n(x)} ${n(y)} 20 20 re f 0 0 0 RG 0.5 w ${n(x + 0.25)} ${n(y + 0.25)} 19.5 19.5 re S ` +
          [6, 10, 14].map((d) => `${n(x + 4)} ${n(y + d)} m ${n(x + 16)} ${n(y + d)} l S`).join(' ');
        ap = stream(c, [x, y, x + 20, y + 20], {});
        extra = { Name: 'Comment', Open: false };
        break;
      }
      case 'FreeText': {
        const [x1, y1, x2, y2] = a.rect; const fs = a.fontSize;
        const lines = a.contents.split('\n');
        let c = `q ${n(x1)} ${n(y1)} ${n(x2 - x1)} ${n(y2 - y1)} re W n BT /Helv ${fs} Tf ${rgb01(a.color).map(n).join(' ')} rg ${n(fs * 1.35)} TL ${n(x1 + 2)} ${n(y2 - fs * 1.0 - 2)} Td\n`;
        for (const l of lines) c += `(${escapeLit(l)}) Tj T*\n`;
        c += 'ET Q';
        ap = stream(c, a.rect, { Font: { Helv: helvRef } });
        extra = { DA: PDFString.of(`/Helv ${fs} Tf ${rgb01(a.color).map(n).join(' ')} rg`), Border: [0, 0, 0] };
        break;
      }
      default: throw new Error('unsupported annotation type ' + a.type);
    }
    const dict = ctx.obj({ ...common, ...extra, AP: { N: ap } });
    const ref = ctx.register(dict);
    if (a.popup) { // popup for a comment on a markup
      const pr = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Popup', Rect: a.popup.rect, Parent: ref, Open: false, F: 28 }));
      dict.set(PDFName.of('Popup'), pr); popupRef = pr;
      dict.set(PDFName.of('Contents'), textString(a.popup.contents));
    }
    page.node.addAnnot(ref);
    if (popupRef) page.node.addAnnot(popupRef);
  }
  return doc.save(); // original bytes + increment (forIncrementalUpdate)
}

/** Flatten: burn every annotation appearance (N stream) into the page content, drop /Annots. Full rewrite. */
export async function flatten(bytes, opts = {}) {
  const doc = await PDFDocument.load(bytes, { password: opts.password, updateMetadata: false });
  const ctx = doc.context;
  let burned = 0;
  for (const page of doc.getPages()) {
    const annots = page.node.Annots();
    if (!annots) continue;
    let ops = 'q\n'; const xobjs = {};
    for (let i = 0; i < annots.size(); i++) {
      const dict = annots.lookup(i);
      const sub = dict.lookup(PDFName.of('Subtype'))?.asString?.();
      if (sub === '/Popup') continue;
      const ap = dict.lookup(PDFName.of('AP'));
      let n_ = ap?.lookup(PDFName.of('N'));
      const f = dict.lookup(PDFName.of('F'));
      if (f && (f.asNumber() & 2)) continue; // hidden
      if (!n_ || !n_.dict) continue; // no appearance stream: cannot burn
      const form = n_.dict;
      const rect = dict.lookup(PDFName.of('Rect')).asArray().map((v) => v.asNumber());
      const bbox = form.lookup(PDFName.of('BBox')).asArray().map((v) => v.asNumber());
      const mArr = form.lookup(PDFName.of('Matrix'))?.asArray().map((v) => v.asNumber()) ?? [1, 0, 0, 1, 0, 0];
      // ISO 32000-1 12.5.5: transformed bbox -> Rect
      const pts = [[bbox[0], bbox[1]], [bbox[2], bbox[1]], [bbox[2], bbox[3]], [bbox[0], bbox[3]]].map(([x, y]) => [mArr[0] * x + mArr[2] * y + mArr[4], mArr[1] * x + mArr[3] * y + mArr[5]]);
      const tx1 = Math.min(...pts.map((p) => p[0])), tx2 = Math.max(...pts.map((p) => p[0])), ty1 = Math.min(...pts.map((p) => p[1])), ty2 = Math.max(...pts.map((p) => p[1]));
      const sx = (rect[2] - rect[0]) / (tx2 - tx1 || 1), sy = (rect[3] - rect[1]) / (ty2 - ty1 || 1);
      const name = `FlatAnn${i}`;
      xobjs[name] = annots.get(i) && ap.get(PDFName.of('N')); // the stream ref
      ops += `q ${n(sx)} 0 0 ${n(sy)} ${n(rect[0] - tx1 * sx)} ${n(rect[1] - ty1 * sy)} cm /${name} Do Q\n`;
      burned++;
    }
    ops += 'Q';
    const res = page.node.normalizedEntries().Resources;
    let xo = res.lookupMaybe(PDFName.of('XObject'), PDFDict);
    if (!xo) { xo = ctx.obj({}); res.set(PDFName.of('XObject'), xo); }
    for (const [k, v] of Object.entries(xobjs)) xo.set(PDFName.of(k), v);
    page.node.addContentStream(ctx.register(ctx.stream(ops)));
    page.node.delete(PDFName.of('Annots'));
  }
  return { bytes: await doc.save({ useObjectStreams: false }), burned };
}
