import {
  PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRef, PDFStream, PDFString, StandardFonts,
} from '@cantoo/pdf-lib';
import type { PDFContext, PDFFont, PDFObject, PDFPage } from '@cantoo/pdf-lib';
import type { SaveSpherePdfExportErrorCode } from '@dude-devtools/contracts/hub';
import { PDF_MAX_PAGES, scanPdfStreams } from '../processing/pdf-extract.js';
import type { ExportOptions, ExportPlan, ExportResult, ExportWarning, PlanMarkup, PlanNote, PlanPage, PlanStroke, PlanTextBox } from './export-types.js';

/**
 * The annotated-copy engine (32-SS4, Milestone 980, PD-227): original PDF bytes plus an `ExportPlan` in, new PDF bytes out. A pure function of its input (no queue, no database, no file): it runs in the export
 * worker child (`export-worker.ts`) and in specs. `@cantoo/pdf-lib` 2.11.1 is pinned exactly and is imported here and nowhere else (the package boundary script enforces it): it has no annotation helper, so each of
 * the six types is built from raw dictionaries and form XObjects, each with an appearance stream so the copy looks the same in Acrobat Reader, Edge and Samsung Notes.
 *
 * - **Default (`flatten: false`).** The document loads with `forIncrementalUpdate: true` and `save()` returns the ORIGINAL bytes plus an increment, so the original is a byte prefix of the result (checked here
 *   before the bytes are returned). The page dictionaries gain a new `/Annots` array (the page's own existing entries first, then ours); nothing else of the page changes. Highlight is a `Multiply` graphics state
 *   over `QuadPoints`; Underline and StrikeOut are line segments from the quads; Ink is an `InkList`; a comment is a `Text` note with a `Popup` (and on a markup the `Contents` and a `Popup` of the markup itself);
 *   a text box is a `FreeText` in Helvetica (WinAnsi only: any other character is written as `?` and reported as an `unsupported-text` warning, because a non-Latin face would need an embedded font).
 * - **Flatten.** A full rewrite: every annotation that has an appearance stream (ours and the file's own) is drawn into a new content stream with the ISO 32000-1 12.5.5 transform of its `/BBox`, `/Matrix` and
 *   `/Rect`, and is removed from `/Annots`; popups go with them. An annotation with no appearance stream, or a hidden one, cannot be burned and stays where it is (a link keeps working). Each page gets its OWN
 *   `/Resources` first (an inherited dictionary is shared by every page below it, and the new XObject names would collide).
 * - **Refusals first.** Size, header, stream pre-scan and page count are checked before the library parses anything of substance, and an ENCRYPTED file is refused before the library is asked to write: its
 *   incremental write loses `/Encrypt` and stores the new streams in clear, so `PDFDocument.load(bytes, { ignoreEncryption: true }).isEncrypted` decides, without a password. A parse that throws is
 *   `invalid-pdf` (or `encrypted` when the file names `/Encrypt` and the parse could not finish), never an exception out of this function.
 */
export const EXPORT_MAX_PDF_BYTES = 64 * 1024 * 1024;
export const EXPORT_MAX_PAGES = PDF_MAX_PAGES;
/** Annotations one page of the INPUT may already list (Milestone 982: the array rewrite is quadratic in the library). */
export const EXPORT_MAX_EXISTING_ANNOTS = 10_000;
/** Ink points per stroke kept after thinning, and per page. */
const INK_POINTS_PER_STROKE = 1500;
const INK_POINTS_PER_PAGE = 60_000;
/** Annotation flag: Print. */
const FLAG_PRINT = 4;
const FLAG_HIDDEN = 2;
const FLAG_NO_VIEW = 32;
const POPUP_FLAGS = 28;
const NOTE_SIZE = 20;

const num = (value: number): string => (Math.round(value * 1000) / 1000).toString();
const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const pdfDate = (date: Date): string => `D:${date.toISOString().replace(/[-:T]/g, '').slice(0, 14)}Z`;
/** Always a hexadecimal UTF-16BE string: nothing in a comment can break out of a literal string. */
const textString = (text: string): PDFHexString => PDFHexString.fromText(text);

function parseColor(value: string): { rgb: [number, number, number]; alpha: number } {
  const m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(value);
  if (m === null) return { rgb: [0, 0, 0], alpha: 1 };
  const hex = m[1]!;
  return {
    rgb: [parseInt(hex.slice(0, 2), 16) / 255, parseInt(hex.slice(2, 4), 16) / 255, parseInt(hex.slice(4, 6), 16) / 255],
    alpha: m[2] === undefined ? 1 : parseInt(m[2], 16) / 255,
  };
}
const rgbOps = (rgb: readonly number[]): string => rgb.map(num).join(' ');

interface Geometry {
  /** The visible box in user space (the crop box clipped to the media box), as pdf.js's `view`. */
  view: [number, number, number, number];
  /** Ink units per user unit. */
  k: number;
}

const refuse = (code: SaveSpherePdfExportErrorCode): ExportResult => ({ ok: false, code });

function hasPdfHeader(bytes: Uint8Array): boolean {
  const head = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 1024)).toString('latin1');
  return head.includes('%PDF-');
}

/** The last `startxref` must point at an `xref` table or a cross-reference stream object: an increment that points its `/Prev` at garbage is a corrupt file, so a damaged one is refused. */
function startXrefLooksValid(bytes: Uint8Array): boolean {
  const tail = Buffer.from(bytes.buffer, bytes.byteOffset + Math.max(0, bytes.byteLength - 2048), Math.min(bytes.byteLength, 2048)).toString('latin1');
  const at = tail.lastIndexOf('startxref');
  if (at < 0) return false;
  const m = /^startxref\s+(\d{1,12})/.exec(tail.slice(at));
  if (m === null) return false;
  const offset = Number(m[1]);
  if (!Number.isSafeInteger(offset) || offset <= 0 || offset >= bytes.byteLength) return false;
  const here = Buffer.from(bytes.buffer, bytes.byteOffset + offset, Math.min(64, bytes.byteLength - offset)).toString('latin1');
  return /^\s*xref\b/.test(here) || /^\s*\d+\s+\d+\s+obj\b/.test(here);
}

const includesEncryptName = (bytes: Uint8Array): boolean => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).includes('/Encrypt');

// ---- Geometry -----------------------------------------------------------------------------------------------------------------------------------

function pageGeometry(page: PDFPage): Geometry {
  const crop = page.getCropBox();
  const media = page.getMediaBox();
  let x0 = Math.max(crop.x, media.x);
  let y0 = Math.max(crop.y, media.y);
  let x1 = Math.min(crop.x + crop.width, media.x + media.width);
  let y1 = Math.min(crop.y + crop.height, media.y + media.height);
  if (![x0, y0, x1, y1].every(isFiniteNumber) || x1 <= x0 || y1 <= y0) {
    x0 = media.x; y0 = media.y; x1 = media.x + media.width; y1 = media.y + media.height;
  }
  if (![x0, y0, x1, y1].every(isFiniteNumber) || x1 <= x0 || y1 <= y0) { x0 = 0; y0 = 0; x1 = 612; y1 = 792; }
  const unit = page.node.lookupMaybe(PDFName.of('UserUnit'), PDFNumber)?.asNumber();
  const userUnit = unit !== undefined && Number.isFinite(unit) && unit > 0 ? unit : 1;
  return { view: [x0, y0, x1, y1], k: (96 / 72) * userUnit };
}

/** Ink space (1/96 inch, top-left of the crop box, y down) to PDF user space. */
const inkToUser = (g: Geometry, x: number, y: number): [number, number] => [g.view[0] + x / g.k, g.view[3] - y / g.k];

// ---- Building the objects -----------------------------------------------------------------------------------------------------------------------

interface Builder {
  ctx: PDFContext;
  author: PDFHexString;
  date: PDFString;
  font: PDFFont | undefined;
  fontRef: PDFRef | undefined;
  warnings: ExportWarning[];
  written: number;
}

const bounds = (points: ReadonlyArray<readonly [number, number]>): [number, number, number, number] => {
  let x0 = Infinity; let y0 = Infinity; let x1 = -Infinity; let y1 = -Infinity;
  for (const [x, y] of points) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  return [x0, y0, x1, y1];
};

function formStream(b: Builder, content: string, bbox: readonly number[], resources: Record<string, unknown>): PDFRef {
  return b.ctx.register(b.ctx.flateStream(content, { Type: 'XObject', Subtype: 'Form', FormType: 1, BBox: [...bbox], Resources: resources as never }));
}

function baseDict(b: Builder, id: string, subtype: string, rect: readonly number[], color: readonly number[] | undefined, flags = FLAG_PRINT): Record<string, unknown> {
  return {
    Type: 'Annot', Subtype: subtype, Rect: [...rect], F: flags, T: b.author, CreationDate: b.date, M: b.date, NM: PDFString.of(id),
    ...(color === undefined ? {} : { C: [...color] }),
  };
}

/** A popup for a comment; returns its reference. The parent gets `/Popup` and the text as `/Contents`. */
function addPopup(b: Builder, parent: PDFDict, parentRef: PDFRef, text: string, anchor: readonly [number, number]): PDFRef {
  const popup = b.ctx.register(b.ctx.obj({ Type: 'Annot', Subtype: 'Popup', Rect: [anchor[0], anchor[1] - 110, anchor[0] + 200, anchor[1]], Parent: parentRef, Open: false, F: POPUP_FLAGS }));
  parent.set(PDFName.of('Popup'), popup);
  parent.set(PDFName.of('Contents'), textString(text));
  return popup;
}

function addMarkup(b: Builder, markup: PlanMarkup): PDFRef[] {
  const quads = markup.quads.filter((q) => q.length === 8 && q.every(isFiniteNumber));
  if (quads.length === 0) return [];
  const { rgb, alpha } = parseColor(markup.color);
  const corners = quads.flatMap((q) => [[q[0]!, q[1]!], [q[2]!, q[3]!], [q[4]!, q[5]!], [q[6]!, q[7]!]] as Array<[number, number]>);
  const rect = bounds(corners);
  const flat = quads.flat();
  const subtype = markup.kind === 'highlight' ? 'Highlight' : markup.kind === 'underline' ? 'Underline' : 'StrikeOut';
  let content: string;
  let resources: Record<string, unknown> = {};
  let extra: Record<string, unknown> = { QuadPoints: flat };
  if (markup.kind === 'highlight') {
    const opacity = alpha < 1 ? alpha : 1;
    const gs = b.ctx.obj({ Type: 'ExtGState', BM: 'Multiply', ca: opacity });
    content = `/GS0 gs\n${rgbOps(rgb)} rg\n`;
    // QuadPoints order is top-left, top-right, bottom-left, bottom-right: the outline runs TL, TR, BR, BL.
    for (const q of quads) content += `${num(q[0]!)} ${num(q[1]!)} m ${num(q[2]!)} ${num(q[3]!)} l ${num(q[6]!)} ${num(q[7]!)} l ${num(q[4]!)} ${num(q[5]!)} l h f\n`;
    resources = { ExtGState: { GS0: gs } };
    extra = { ...extra, CA: opacity };
  } else {
    content = `${rgbOps(rgb)} RG 1 J\n`;
    for (const q of quads) {
      const [tlx, tly, trx, try_, blx, bly, brx, bry] = q as [number, number, number, number, number, number, number, number];
      const height = Math.hypot(tlx - blx, tly - bly);
      content += `${num(Math.min(2, Math.max(0.5, height * 0.06)))} w\n`;
      if (markup.kind === 'underline') {
        // The bottom edge, moved a little toward the glyphs so the line sits on the text and not under the quad.
        const dx = (tlx - blx) * 0.08;
        const dy = (tly - bly) * 0.08;
        content += `${num(blx + dx)} ${num(bly + dy)} m ${num(brx + dx)} ${num(bry + dy)} l S\n`;
      } else {
        content += `${num((tlx + blx) / 2)} ${num((tly + bly) / 2)} m ${num((trx + brx) / 2)} ${num((try_ + bry) / 2)} l S\n`;
      }
    }
  }
  const ap = formStream(b, content, rect, resources);
  const dict = b.ctx.obj({ ...baseDict(b, markup.id, subtype, rect, rgb), ...extra, AP: { N: ap } });
  const ref = b.ctx.register(dict);
  const out = [ref];
  if (markup.comment !== undefined && markup.comment.length > 0) out.push(addPopup(b, dict, ref, markup.comment, [rect[2], rect[3]]));
  b.written += 1;
  return out;
}

function addNote(b: Builder, note: PlanNote): PDFRef[] {
  const [px, py] = note.point;
  if (!isFiniteNumber(px) || !isFiniteNumber(py)) return [];
  const rect = [px, py - NOTE_SIZE, px + NOTE_SIZE, py] as const;
  const { rgb } = parseColor(note.color);
  const [x, y] = [rect[0], rect[1]];
  const content = `${rgbOps(rgb)} rg ${num(x)} ${num(y)} ${NOTE_SIZE} ${NOTE_SIZE} re f 0 0 0 RG 0.5 w ${num(x + 0.25)} ${num(y + 0.25)} 19.5 19.5 re S `
    + [6, 10, 14].map((d) => `${num(x + 4)} ${num(y + d)} m ${num(x + 16)} ${num(y + d)} l S`).join(' ');
  const ap = formStream(b, content, rect, {});
  const dict = b.ctx.obj({ ...baseDict(b, note.id, 'Text', rect, rgb), Name: 'Comment', Open: false, AP: { N: ap } });
  const ref = b.ctx.register(dict);
  const popup = addPopup(b, dict, ref, note.text, [rect[2], rect[3]]);
  b.written += 1;
  return [ref, popup];
}

/** The text with every character the font cannot encode replaced by `?`; the second value says whether any was. */
function encodable(font: PDFFont, text: string): [string, boolean] {
  const set = new Set(font.getCharacterSet());
  let out = '';
  let replaced = false;
  for (const ch of text.replace(/\r\n?/g, '\n').replace(/\t/g, ' ')) {
    const cp = ch.codePointAt(0)!;
    if (ch === '\n' || set.has(cp)) out += ch;
    else { out += '?'; replaced = true; }
  }
  return [out, replaced];
}

/** Greedy word wrap to a width in points; a word wider than the line is broken. */
function wrapLines(font: PDFFont, text: string, size: number, width: number): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split('\n')) {
    let line = '';
    for (const word of paragraph.split(' ')) {
      const candidate = line === '' ? word : `${line} ${word}`;
      if (font.widthOfTextAtSize(candidate, size) <= width || line === '' && candidate === '') { line = candidate; continue; }
      if (line !== '') { lines.push(line); line = ''; }
      let rest = word;
      while (font.widthOfTextAtSize(rest, size) > width && rest.length > 1) {
        let cut = rest.length - 1;
        while (cut > 1 && font.widthOfTextAtSize(rest.slice(0, cut), size) > width) cut -= 1;
        lines.push(rest.slice(0, cut));
        rest = rest.slice(cut);
      }
      line = rest;
    }
    lines.push(line);
  }
  return lines;
}

function addTextBox(b: Builder, box: PlanTextBox): PDFRef[] {
  const font = b.font;
  const fontRef = b.fontRef;
  if (font === undefined || fontRef === undefined || ![box.x, box.y, box.width, box.height, box.fontSize].every(isFiniteNumber)) return [];
  const [text, replaced] = encodable(font, box.text);
  if (replaced) b.warnings.push({ code: 'unsupported-text', id: box.id });
  const rect = [box.x, box.y - box.height, box.x + box.width, box.y] as const;
  const { rgb } = parseColor(box.color);
  const fs = box.fontSize;
  const lines = wrapLines(font, text, fs, Math.max(1, box.width - 4));
  let content = `q ${num(rect[0])} ${num(rect[1])} ${num(box.width)} ${num(box.height)} re W n BT /Helv ${num(fs)} Tf ${rgbOps(rgb)} rg ${num(fs * 1.35)} TL ${num(rect[0] + 2)} ${num(rect[3] - 2 - fs)} Td\n`;
  for (const line of lines) content += `${font.encodeText(line).toString()} Tj T*\n`;
  content += 'ET Q';
  const ap = formStream(b, content, rect, { Font: { Helv: fontRef } });
  const dict = b.ctx.obj({
    ...baseDict(b, box.id, 'FreeText', rect, undefined), DA: PDFString.of(`/Helv ${num(fs)} Tf ${rgbOps(rgb)} rg`), Contents: textString(box.text), Border: [0, 0, 0], AP: { N: ap },
  });
  b.written += 1;
  return [b.ctx.register(dict)];
}

/** Thins a stroke: drops points closer than a quarter unit to the last kept one and caps the count by even subsampling (the end point is always kept). */
function thin(points: ReadonlyArray<readonly [number, number]>): Array<[number, number]> {
  const kept: Array<[number, number]> = [];
  for (const p of points) {
    const last = kept[kept.length - 1];
    if (last === undefined || Math.hypot(p[0] - last[0], p[1] - last[1]) >= 0.25) kept.push([p[0], p[1]]);
  }
  const final = points[points.length - 1];
  if (final !== undefined && kept.length > 0 && (kept[kept.length - 1]![0] !== final[0] || kept[kept.length - 1]![1] !== final[1])) kept.push([final[0], final[1]]);
  if (kept.length <= INK_POINTS_PER_STROKE) return kept;
  const step = (kept.length - 1) / (INK_POINTS_PER_STROKE - 1);
  return Array.from({ length: INK_POINTS_PER_STROKE }, (_unused, i) => kept[Math.round(i * step)]!);
}

function addInk(b: Builder, strokes: readonly PlanStroke[], g: Geometry, budget: { points: number }): PDFRef[] {
  const groups = new Map<string, { color: string; highlighter: boolean; width: number; lines: Array<Array<[number, number]>> }>();
  for (const stroke of strokes) {
    if (!isFiniteNumber(stroke.size) || stroke.points.length === 0 || budget.points <= 0) continue;
    const user = thin(stroke.points.filter((p) => isFiniteNumber(p[0]) && isFiniteNumber(p[1])).map(([x, y]) => inkToUser(g, x, y)));
    if (user.length === 0) continue;
    budget.points -= user.length;
    const width = Math.max(0.1, Math.round((stroke.size / g.k) * 100) / 100);
    const key = `${stroke.color}|${stroke.highlighter ? 'h' : 'p'}|${width}`;
    const group = groups.get(key) ?? { color: stroke.color, highlighter: stroke.highlighter, width, lines: [] };
    group.lines.push(user);
    groups.set(key, group);
  }
  const refs: PDFRef[] = [];
  let index = 0;
  for (const group of groups.values()) {
    const { rgb, alpha } = parseColor(group.color);
    const opacity = group.highlighter && alpha === 1 ? 0.4 : alpha;
    const all = group.lines.flat();
    const pad = group.width / 2 + 1;
    const box = bounds(all);
    const rect = [box[0] - pad, box[1] - pad, box[2] + pad, box[3] + pad] as const;
    let content = `${num(group.width)} w 1 J 1 j ${rgbOps(rgb)} RG\n`;
    for (const line of group.lines) {
      const [first, ...rest] = line as [[number, number], ...Array<[number, number]>];
      content += `${num(first[0])} ${num(first[1])} m `;
      if (rest.length === 0) content += `${num(first[0])} ${num(first[1])} l `;
      for (const p of rest) content += `${num(p[0])} ${num(p[1])} l `;
      content += 'S\n';
    }
    let resources: Record<string, unknown> = {};
    if (group.highlighter || opacity < 1) {
      resources = { ExtGState: { GS0: b.ctx.obj({ Type: 'ExtGState', ...(group.highlighter ? { BM: 'Multiply' } : {}), CA: opacity, ca: opacity }) } };
      content = `/GS0 gs\n${content}`;
    }
    const ap = formStream(b, content, rect, resources);
    const id = `ink-${strokes[0]?.id ?? 'p'}-${index}`.slice(0, 60);
    index += 1;
    const dict = b.ctx.obj({
      ...baseDict(b, id, 'Ink', rect, rgb), InkList: group.lines.map((line) => line.flat()), BS: { W: group.width, S: 'S' }, ...(opacity < 1 ? { CA: opacity } : {}), AP: { N: ap },
    });
    refs.push(b.ctx.register(dict));
    b.written += 1;
  }
  return refs;
}

function existingEntries(page: PDFPage): PDFObject[] {
  try {
    return page.node.Annots()?.asArray() ?? [];
  } catch {
    return [];
  }
}

function buildPage(b: Builder, page: PDFPage, plan: PlanPage, g: Geometry, budget: { points: number }): PDFRef[] {
  const refs: PDFRef[] = [];
  for (const m of plan.markup) refs.push(...addMarkup(b, m));
  for (const n of plan.notes) refs.push(...addNote(b, n));
  for (const t of plan.textBoxes) refs.push(...addTextBox(b, t));
  if (plan.ink.length > 0) refs.push(...addInk(b, plan.ink, g, budget));
  return refs;
}

// ---- Flatten ------------------------------------------------------------------------------------------------------------------------------------

const rectOf = (dict: PDFDict, key: string): [number, number, number, number] | undefined => {
  const array = dict.lookupMaybe(PDFName.of(key), PDFArray);
  if (array === undefined || array.size() < 4) return undefined;
  const out: number[] = [];
  for (let i = 0; i < 4; i += 1) {
    const value = array.lookupMaybe(i, PDFNumber)?.asNumber();
    if (value === undefined || !Number.isFinite(value)) return undefined;
    out.push(value);
  }
  return [out[0]!, out[1]!, out[2]!, out[3]!];
};

/** The page's own resources: a copy of what it inherits, with its own `XObject` dictionary, so adding names here changes no other page. */
function ownResources(ctx: PDFContext, page: PDFPage): PDFDict {
  const inherited = page.node.Resources();
  const resources = ctx.obj({});
  if (inherited !== undefined) for (const [key, value] of inherited.entries()) resources.set(key, value);
  const xobject = ctx.obj({});
  const existing = inherited?.lookupMaybe(PDFName.of('XObject'), PDFDict);
  if (existing !== undefined) for (const [key, value] of existing.entries()) xobject.set(key, value);
  resources.set(PDFName.of('XObject'), xobject);
  page.node.set(PDFName.of('Resources'), resources);
  return xobject;
}

/** Burns the page's annotations that have an appearance stream into a new content stream and rewrites `/Annots` with what is left. Returns how many were burned. */
function flattenPage(ctx: PDFContext, page: PDFPage, entries: PDFObject[], warnings: ExportWarning[], pageIndex: number): number {
  const kept: PDFObject[] = [];
  const names: Array<[string, PDFRef]> = [];
  let ops = '';
  let dropped = 0;
  entries.forEach((entry, index) => {
    const looked = ctx.lookup(entry);
    const dict = looked instanceof PDFDict ? looked : undefined;
    if (dict === undefined) { kept.push(entry); return; }
    const subtype = dict.lookupMaybe(PDFName.of('Subtype'), PDFName)?.decodeText();
    if (subtype === 'Popup') { dropped += 1; return; }
    const flags = dict.lookupMaybe(PDFName.of('F'), PDFNumber)?.asNumber() ?? 0;
    if ((flags & FLAG_HIDDEN) !== 0 || (flags & FLAG_NO_VIEW) !== 0) { kept.push(entry); return; }
    const ap = dict.lookupMaybe(PDFName.of('AP'), PDFDict);
    let normal: PDFObject | undefined = ap?.get(PDFName.of('N'));
    const first = normal === undefined ? undefined : ctx.lookup(normal);
    if (first instanceof PDFDict && !(first instanceof PDFStream)) {
      // A dictionary of appearance states: the one `/AS` names.
      const state = dict.lookupMaybe(PDFName.of('AS'), PDFName);
      normal = state === undefined ? undefined : first.get(state);
    }
    const form = normal === undefined ? undefined : ctx.lookup(normal);
    const rect = rectOf(dict, 'Rect');
    const bbox = form instanceof PDFStream ? rectOf(form.dict, 'BBox') : undefined;
    if (!(normal instanceof PDFRef) || !(form instanceof PDFStream) || rect === undefined || bbox === undefined) {
      if (subtype !== 'Link') warnings.push({ code: 'no-appearance', id: `${pageIndex}:${index}` });
      kept.push(entry);
      return;
    }
    const matrixArray = form.dict.lookupMaybe(PDFName.of('Matrix'), PDFArray);
    const m = [1, 0, 0, 1, 0, 0];
    if (matrixArray !== undefined && matrixArray.size() === 6) {
      for (let i = 0; i < 6; i += 1) { const v = matrixArray.lookupMaybe(i, PDFNumber)?.asNumber(); if (v !== undefined && Number.isFinite(v)) m[i] = v; }
    }
    // ISO 32000-1 12.5.5: the appearance box transformed by its matrix is fitted to the annotation rectangle.
    const corners = [[bbox[0], bbox[1]], [bbox[2], bbox[1]], [bbox[2], bbox[3]], [bbox[0], bbox[3]]].map(([x, y]) => [m[0]! * x! + m[2]! * y! + m[4]!, m[1]! * x! + m[3]! * y! + m[5]!] as [number, number]);
    const [tx0, ty0, tx1, ty1] = bounds(corners);
    const sx = (Math.max(rect[0], rect[2]) - Math.min(rect[0], rect[2])) / (tx1 - tx0 || 1);
    const sy = (Math.max(rect[1], rect[3]) - Math.min(rect[1], rect[3])) / (ty1 - ty0 || 1);
    const name = `DudeFlat${names.length}`;
    names.push([name, normal]);
    ops += `q ${num(sx)} 0 0 ${num(sy)} ${num(Math.min(rect[0], rect[2]) - tx0 * sx)} ${num(Math.min(rect[1], rect[3]) - ty0 * sy)} cm /${name} Do Q\n`;
  });
  if (names.length === 0 && dropped === 0) return 0;
  if (names.length > 0) {
    const xobject = ownResources(ctx, page);
    for (const [name, ref] of names) xobject.set(PDFName.of(name), ref);
    page.node.addContentStream(ctx.register(ctx.flateStream(ops)));
  }
  if (kept.length === 0) page.node.delete(PDFName.of('Annots'));
  else page.node.set(PDFName.of('Annots'), ctx.obj(kept));
  return names.length;
}

// ---- The entry point ----------------------------------------------------------------------------------------------------------------------------

const equalPrefix = (whole: Uint8Array, prefix: Uint8Array): boolean =>
  whole.byteLength >= prefix.byteLength && Buffer.compare(Buffer.from(whole.buffer, whole.byteOffset, prefix.byteLength), Buffer.from(prefix.buffer, prefix.byteOffset, prefix.byteLength)) === 0;

/**
 * Writes the plan into a copy of `input`. Never throws: every failure is a closed code. `input` is never modified (the library copies what it needs and the increment is appended to a new buffer).
 */
export async function exportAnnotatedPdf(input: Uint8Array, plan: ExportPlan, options: ExportOptions): Promise<ExportResult> {
  const { flatten } = options;
  if (input.byteLength > EXPORT_MAX_PDF_BYTES) return refuse('too-large');
  if (!hasPdfHeader(input)) return refuse('invalid-pdf');
  if (plan.annotations === 0) return refuse('no-annotations');
  if (!scanPdfStreams(input)) return refuse('invalid-pdf');

  // The probe decides "encrypted" before anything is written; it keeps nothing.
  let pageCount: number;
  try {
    const probe = await PDFDocument.load(input, { ignoreEncryption: true, updateMetadata: false });
    if (probe.isEncrypted) return refuse('encrypted');
    pageCount = probe.getPageCount();
  } catch {
    return refuse(includesEncryptName(input) ? 'encrypted' : 'invalid-pdf');
  }
  if (pageCount > EXPORT_MAX_PAGES) return refuse('too-many-pages');
  if (pageCount === 0) return refuse('invalid-pdf');
  if (!flatten && !startXrefLooksValid(input)) return refuse('invalid-pdf');

  const failure: SaveSpherePdfExportErrorCode = flatten ? 'flatten-failed' : 'invalid-pdf';
  let doc: PDFDocument;
  try {
    doc = await PDFDocument.load(input, { updateMetadata: false, ...(flatten ? {} : { forIncrementalUpdate: true }) });
  } catch {
    return refuse('invalid-pdf');
  }
  const warnings: ExportWarning[] = [];
  let written = 0;
  let output: Uint8Array;
  try {
    const date = options.date ?? new Date();
    const needsFont = plan.pages.some((p) => p.textBoxes.length > 0);
    const font = needsFont ? await doc.embedStandardFont(StandardFonts.Helvetica) : undefined;
    const builder: Builder = {
      ctx: doc.context, author: textString(options.author ?? 'DUDE'), date: PDFString.of(pdfDate(date)), font, fontRef: font?.ref, warnings, written: 0,
    };
    const pages = doc.getPages();
    if (pages.length !== pageCount) return refuse('invalid-pdf');
    // The library's change registration is quadratic in the length of an array it writes: a page that already lists a hostile number of annotations (100,000 references took 100 seconds) is refused up front.
    if (pages.some((page) => existingEntries(page).length > EXPORT_MAX_EXISTING_ANNOTS)) return refuse('too-large');
    const flattenPages: Array<{ page: PDFPage; entries: PDFObject[]; index: number }> = [];
    for (const planned of plan.pages) {
      const page = pages[planned.pageIndex];
      if (page === undefined) { warnings.push({ code: 'page-out-of-range', id: String(planned.pageIndex) }); continue; }
      const refs = buildPage(builder, page, planned, pageGeometry(page), { points: INK_POINTS_PER_PAGE });
      if (refs.length === 0) continue;
      const entries = [...existingEntries(page), ...refs];
      if (flatten) flattenPages.push({ page, entries, index: planned.pageIndex });
      else page.node.set(PDFName.of('Annots'), doc.context.obj(entries));
    }
    written = builder.written;
    if (flatten) {
      // The file's own annotations are burned too, on every page that has any, not only the pages we added to.
      const seen = new Set(flattenPages.map((entry) => entry.index));
      pages.forEach((page, index) => { if (!seen.has(index)) { const entries = existingEntries(page); if (entries.length > 0) flattenPages.push({ page, entries, index }); } });
      for (const entry of flattenPages) flattenPage(doc.context, entry.page, entry.entries, warnings, entry.index);
    }
    if (written === 0) return refuse('no-annotations');
    output = await doc.save(flatten ? { useObjectStreams: false } : {});
  } catch {
    return refuse(failure);
  }

  // The result must be a document of the same shape; an increment must keep the original as its byte prefix.
  if (!flatten && (output.byteLength <= input.byteLength || !equalPrefix(output, input))) return refuse(failure);
  try {
    const check = await PDFDocument.load(output, { ignoreEncryption: true, updateMetadata: false });
    if (check.getPageCount() !== pageCount) return refuse(failure);
  } catch {
    return refuse(failure);
  }
  return { ok: true, bytes: output, written, warnings: warnings.slice(0, 200), flattened: flatten, pages: pageCount };
}
