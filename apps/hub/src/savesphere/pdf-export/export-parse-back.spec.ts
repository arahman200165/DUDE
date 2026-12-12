import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, PDFRef, decodePDFRawStream } from '@cantoo/pdf-lib';
import { assemble } from '../processing/pdf-fixtures.js';
import { exportAnnotatedPdf } from './export-engine.js';
import type { ExportPlan, PlanPage } from './export-types.js';

/**
 * Track B suite: what the export writes, read back by a SECOND parser (32-SS4, Milestone 982, PD-227). pdf.js (the legacy build in Node) re-reads the annotations of the exported file, and `@cantoo/pdf-lib` walks the raw
 * dictionaries for the parts pdf.js hides (the appearance stream, the popup link, the blend mode). The page is `/Rotate 90` with an offset CropBox, so a quad, a rectangle or an InkList that were mapped through the wrong
 * origin or rotation land somewhere else and fail the numbers below. Opt-in structural checks run `qpdf --check` and `mutool` when they are installed and skip cleanly when they are not.
 */
const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const latin1 = (text: string): Buffer => Buffer.from(text, 'latin1');
const DATE = new Date('2026-12-12T10:00:00Z');
const K = 96 / 72;
const CROP = { x0: 10, y0: 20, x1: 600, y1: 780 };

/** A one-page document: `/Rotate 90`, a MediaBox larger than the CropBox, text on the page and its font on the page. */
function rotatedPdf(extra = ''): Buffer {
  const content = 'BT /F1 12 Tf 72 720 Td (Rotated source text) Tj ET\n';
  return assemble([
    latin1('<< /Type /Catalog /Pages 2 0 R >>'),
    latin1('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'),
    latin1(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /CropBox [${CROP.x0} ${CROP.y0} ${CROP.x1} ${CROP.y1}] /Rotate 90 /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R ${extra} >>`),
    latin1(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`),
    latin1('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'),
  ], 1);
}

const emptyPage = (pageIndex: number, part: Partial<PlanPage> = {}): PlanPage => ({ pageIndex, markup: [], notes: [], textBoxes: [], ink: [], ...part });
const planOf = (...pages: PlanPage[]): ExportPlan => ({ pages, annotations: pages.reduce((n, p) => n + p.markup.length + p.notes.length + p.textBoxes.length + p.ink.length, 0), skipped: 0 });

const QUAD = [100, 700, 220, 700, 100, 686, 220, 686];
const INK_POINTS: Array<[number, number]> = [[100, 100], [160, 160], [220, 100]];
const BOX = { x: 150, y: 450, width: 180, height: 50 };
const everything = (): ExportPlan => planOf(emptyPage(0, {
  markup: [
    { id: 'hl', kind: 'highlight', quads: [QUAD], color: '#ffeb3b', comment: 'highlight comment' },
    { id: 'ul', kind: 'underline', quads: [QUAD.map((n, i) => (i % 2 === 1 ? n - 40 : n))], color: '#2196f3' },
    { id: 'so', kind: 'strikeout', quads: [QUAD.map((n, i) => (i % 2 === 1 ? n - 80 : n))], color: '#f44336' },
  ],
  notes: [{ id: 'nt', point: [300, 300], text: 'a point comment', color: '#ffeb3b' }],
  textBoxes: [{ id: 'tb', ...BOX, fontSize: 12, text: 'Hello text box', color: '#000000' }],
  ink: [{ id: 'ik', size: 3, color: '#ff0000', highlighter: false, points: INK_POINTS }],
}));

type Pdfjs = typeof import('pdfjs-dist/legacy/build/pdf.mjs');
interface ReadAnnotation { subtype: string; id?: string; hasAppearance?: boolean; rect: number[]; quadPoints?: ArrayLike<number>; inkLists?: ArrayLike<number>[]; contentsObj?: { str: string }; color?: ArrayLike<number> | null }
async function readPdf(bytes: Uint8Array): Promise<{ annotations: ReadAnnotation[]; text: string; rotate: number; items: Array<{ str: string; transform: number[] }> }> {
  const pdfjs: Pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  (globalThis as Record<string, unknown>)['pdfjsWorker'] ??= await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), disableFontFace: true, useSystemFonts: false, useWorkerFetch: false, enableXfa: false, verbosity: 0 });
  const doc = await task.promise;
  const page = await doc.getPage(1);
  const annotations = (await page.getAnnotations()) as unknown as ReadAnnotation[];
  const content = await page.getTextContent();
  const items = content.items.filter((item) => 'str' in item).map((item) => ({ str: (item as { str: string }).str, transform: [...(item as { transform: number[] }).transform] }));
  const result = { annotations, text: items.map((i) => i.str).join(' '), rotate: page.rotate, items };
  await task.destroy();
  return result;
}

const close = (actual: ArrayLike<number>, expected: readonly number[], tolerance = 0.01): void => {
  expect(actual.length).toBe(expected.length);
  expected.forEach((value, i) => expect(Math.abs(actual[i]! - value), `index ${i}: ${actual[i]} vs ${value}`).toBeLessThanOrEqual(tolerance));
};
/** Ink space (1/96 inch, top-left of the CropBox, y down) to user space, the arithmetic the engine documents. */
const inkToUser = (x: number, y: number): [number, number] => [CROP.x0 + x / K, CROP.y1 - y / K];

async function exportOk(input: Uint8Array, plan: ExportPlan, flatten: boolean): Promise<Uint8Array> {
  const result = await exportAnnotatedPdf(input, plan, { flatten, date: DATE, author: 'Tester' });
  if (!result.ok) throw new Error(`export refused: ${result.code}`);
  return result.bytes;
}

/** The raw annotation dictionaries of page 0 of an output, with the library's own resolver. */
async function rawAnnotations(bytes: Uint8Array): Promise<Array<{ dict: PDFDict; subtype: string }>> {
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  const annots = doc.getPages()[0]!.node.Annots();
  if (annots === undefined) return [];
  return annots.asArray().map((ref) => {
    const dict = doc.context.lookup(ref, PDFDict);
    return { dict, subtype: (dict.get(PDFName.of('Subtype')) as PDFName).decodeText() };
  });
}
const normalStream = (ctx: PDFDocument, dict: PDFDict): PDFRawStream | undefined => {
  const ap = dict.lookupMaybe(PDFName.of('AP'), PDFDict);
  const n = ap?.get(PDFName.of('N'));
  return n instanceof PDFRef ? (ctx.context.lookup(n) as PDFRawStream) : undefined;
};

describe('export parse-back: every annotation kind on a /Rotate 90 page with an offset CropBox', () => {
  it('the original is a byte prefix of the incremental export and its SHA-256 is unchanged', async () => {
    const input = rotatedPdf();
    const before = sha(input);
    const out = await exportOk(input, everything(), false);
    expect(sha(input)).toBe(before);
    expect(Buffer.from(out.subarray(0, input.length)).equals(input)).toBe(true);
    expect(sha(out)).not.toBe(before);
  });

  it('pdf.js reads the expected subtypes, the page is still /Rotate 90, and every non-popup annotation has an appearance', async () => {
    const out = await exportOk(rotatedPdf(), everything(), false);
    const read = await readPdf(out);
    expect(read.rotate).toBe(90);
    expect(read.annotations.map((a) => a.subtype).sort()).toEqual(['FreeText', 'Highlight', 'Ink', 'Popup', 'Popup', 'StrikeOut', 'Text', 'Underline']);
    for (const a of read.annotations.filter((x) => x.subtype !== 'Popup')) expect(a.hasAppearance, a.subtype).toBe(true);
    expect(read.text).toContain('Rotated source text');
  });

  it('maps quads, rectangles and the InkList in user space of the un-rotated page', async () => {
    const out = await exportOk(rotatedPdf(), everything(), false);
    const read = await readPdf(out);
    const by = (subtype: string): ReadAnnotation => read.annotations.find((a) => a.subtype === subtype)!;
    // markup: the QuadPoints are the model's quads exactly, the Rect covers them
    close(by('Highlight').quadPoints!, QUAD, 0.001);
    const rect = by('Highlight').rect;
    expect(rect[0]).toBeLessThanOrEqual(100);
    expect(rect[1]).toBeLessThanOrEqual(686);
    expect(rect[2]).toBeGreaterThanOrEqual(220);
    expect(rect[3]).toBeGreaterThanOrEqual(700);
    close(by('Underline').quadPoints!, QUAD.map((n, i) => (i % 2 === 1 ? n - 40 : n)), 0.001);
    close(by('StrikeOut').quadPoints!, QUAD.map((n, i) => (i % 2 === 1 ? n - 80 : n)), 0.001);
    expect(by('Highlight').contentsObj?.str).toBe('highlight comment');
    // ink: ink space (top-left of the CropBox, 96 dpi, y down) to user space, whatever the page rotation
    // pdf.js hands the InkList as flat x, y numbers
    const points = Array.from(by('Ink').inkLists![0] as unknown as ArrayLike<number>);
    close(points, INK_POINTS.flatMap(([x, y]) => inkToUser(x, y)), 0.02);
    // text box: the corner is the TOP-left in user space, the box extends down
    close(by('FreeText').rect, [BOX.x, BOX.y - BOX.height, BOX.x + BOX.width, BOX.y], 0.01);
    expect(by('FreeText').contentsObj?.str).toBe('Hello text box');
    // comment: a note icon at the point, text and a popup
    const note = by('Text');
    expect(note.rect[0]).toBeGreaterThanOrEqual(295);
    expect(note.rect[0]).toBeLessThanOrEqual(305);
    expect(note.contentsObj?.str).toBe('a point comment');
  });

  it('writes a Flate appearance form per annotation (BBox, Resources), the highlight as Multiply, and a popup that points back at its parent', async () => {
    const out = await exportOk(rotatedPdf(), everything(), false);
    const doc = await PDFDocument.load(out, { ignoreEncryption: true, updateMetadata: false });
    const raws = await rawAnnotations(out);
    for (const { dict, subtype } of raws) {
      if (subtype === 'Popup') {
        expect(dict.get(PDFName.of('Parent'))).toBeInstanceOf(PDFRef);
        continue;
      }
      const stream = normalStream(doc, dict);
      expect(stream, `${subtype} /AP /N`).toBeDefined();
      expect((stream!.dict.get(PDFName.of('Subtype')) as PDFName).decodeText()).toBe('Form');
      expect(stream!.dict.lookupMaybe(PDFName.of('BBox'), PDFArray)?.size()).toBe(4);
      expect(stream!.dict.get(PDFName.of('Filter'))?.toString()).toContain('FlateDecode');
      expect(decodePDFRawStream(stream!).decode().length).toBeGreaterThan(0);
      expect(dict.get(PDFName.of('NM'))).toBeDefined();
    }
    const highlight = raws.find((r) => r.subtype === 'Highlight')!;
    const hlStream = normalStream(doc, highlight.dict)!;
    const resources = hlStream.dict.lookupMaybe(PDFName.of('Resources'), PDFDict)!;
    const states = resources.lookupMaybe(PDFName.of('ExtGState'), PDFDict)!;
    const first = states.get(states.keys()[0]!)!;
    const gs = first instanceof PDFRef ? doc.context.lookup(first, PDFDict) : (first as PDFDict);
    expect(gs.get(PDFName.of('BM'))?.toString()).toBe('/Multiply');
    expect(raws.filter((r) => r.subtype === 'Popup')).toHaveLength(2);
  });

  it('keeps a /Rotate 90 page with an existing /Annots entry: ours are added after it, in one array', async () => {
    const input = assemble([
      latin1('<< /Type /Catalog /Pages 2 0 R >>'),
      latin1('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'),
      latin1(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /CropBox [${CROP.x0} ${CROP.y0} ${CROP.x1} ${CROP.y1}] /Rotate 90 /Annots [6 0 R] >>`),
      latin1('<< /Length 0 >>\nstream\n\nendstream'),
      latin1('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'),
      latin1('<< /Type /Annot /Subtype /Square /Rect [10 10 50 50] /C [1 0 0] /Contents (original) >>'),
    ], 1);
    const out = await exportOk(input, everything(), false);
    const read = await readPdf(out);
    expect(read.annotations[0]!.subtype).toBe('Square');
    expect(read.annotations.map((a) => a.subtype)).toEqual(expect.arrayContaining(['Highlight', 'Ink', 'FreeText']));
    expect(read.annotations.filter((a) => a.subtype === 'Square')).toHaveLength(1);
  });
});

describe('export parse-back: Flatten', () => {
  it('removes the real annotations, keeps the page rotation and the original text, and the text-box text stays extractable inside the box', async () => {
    const out = await exportOk(rotatedPdf(), everything(), true);
    const read = await readPdf(out);
    expect(read.annotations).toEqual([]);
    expect(Buffer.from(out).includes('/Annots')).toBe(false);
    expect(read.rotate).toBe(90);
    expect(read.text).toContain('Rotated source text');
    const boxText = read.items.find((i) => i.str.includes('Hello'))!;
    expect(boxText, 'the flattened text box text').toBeDefined();
    const [x, y] = [boxText.transform[4]!, boxText.transform[5]!];
    expect(x).toBeGreaterThanOrEqual(BOX.x);
    expect(x).toBeLessThanOrEqual(BOX.x + BOX.width);
    expect(y).toBeGreaterThanOrEqual(BOX.y - BOX.height);
    expect(y).toBeLessThanOrEqual(BOX.y);
  });

  it('burns a page that inherits /Resources from the page tree, with the new XObjects on the page\'s own dictionary', async () => {
    const input = assemble([
      latin1('<< /Type /Catalog /Pages 2 0 R >>'),
      latin1('<< /Type /Pages /Kids [3 0 R] /Count 1 /Resources << /Font << /F1 5 0 R >> >> /MediaBox [0 0 612 792] >>'),
      latin1('<< /Type /Page /Parent 2 0 R /Rotate 90 /Contents 4 0 R >>'),
      latin1('<< /Length 52 >>\nstream\nBT /F1 12 Tf 72 720 Td (Inherited text) Tj ET\n\nendstream'),
      latin1('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'),
    ], 1);
    const plan = planOf(emptyPage(0, { textBoxes: [{ id: 't', x: 50, y: 300, width: 160, height: 40, fontSize: 11, text: 'Boxed inherited', color: '#000000' }], ink: [{ id: 'k', size: 2, color: '#00f', highlighter: false, points: [[5, 5], [100, 100]] }] }));
    const out = await exportOk(input, plan, true);
    const read = await readPdf(out);
    expect(read.annotations).toEqual([]);
    expect(read.text).toContain('Inherited text');
    expect(read.text).toContain('Boxed inherited');
    const doc = await PDFDocument.load(out, { ignoreEncryption: true, updateMetadata: false });
    const page = doc.getPages()[0]!.node;
    expect(page.has(PDFName.of('Resources'))).toBe(true);
  });
});

describe('export parse-back: text, damaged references and encryption', () => {
  const plan = (): ExportPlan => planOf(emptyPage(0, { textBoxes: [{ id: 'tb', ...BOX, fontSize: 12, text: 'Latin 日本語 and é', color: '#000000' }] }));

  it('non-Latin text-box text is "?" in the appearance stream with a warning, and /Contents keeps the Unicode text', async () => {
    const result = await exportAnnotatedPdf(rotatedPdf(), plan(), { flatten: false, date: DATE });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.warnings).toEqual([{ code: 'unsupported-text', id: 'tb' }]);
    const doc = await PDFDocument.load(result.bytes, { ignoreEncryption: true, updateMetadata: false });
    const [freeText] = (await rawAnnotations(result.bytes)).filter((r) => r.subtype === 'FreeText');
    const content = Buffer.from(decodePDFRawStream(normalStream(doc, freeText!.dict)!).decode()).toString('latin1');
    // the text is written as a hex WinAnsi string: "Latin ??? and " then 0xE9 (é is Latin-1, the three CJK characters are not)
    expect(content.toUpperCase()).toContain('<4C6174696E203F3F3F20616E6420E9>');
    expect((await readPdf(result.bytes)).annotations.find((a) => a.subtype === 'FreeText')?.contentsObj?.str).toBe('Latin 日本語 and é');
  });

  it('a damaged or hybrid cross-reference is a closed code or a valid file, never a crash, and an incremental export of one never keeps a bad /Prev', async () => {
    const good = rotatedPdf().toString('latin1');
    const variants: Array<[string, Buffer]> = [
      ['startxref past the end', latin1(good.replace(/startxref\n\d+/, 'startxref\n99999999'))],
      ['startxref zero', latin1(good.replace(/startxref\n\d+/, 'startxref\n0'))],
      ['hybrid /XRefStm pointing into an object', latin1(good.replace('/Size ', '/XRefStm 9 /Size '))],
      ['hybrid /XRefStm pointing past the end', latin1(good.replace('/Size ', '/XRefStm 999999 /Size '))],
      ['xref table offsets all wrong', latin1(good.replace(/(\d{10}) 00000 n/g, '0000000042 00000 n'))],
      ['xref keyword removed', latin1(good.replace('xref\n0 6', 'xxxx\n0 6'))],
    ];
    for (const [name, bytes] of variants) {
      for (const flatten of [false, true]) {
        const result = await exportAnnotatedPdf(bytes, everything(), { flatten, date: DATE });
        if (result.ok) {
          const read = await readPdf(result.bytes).catch(() => undefined);
          expect(read, `${name} (flatten ${flatten}) produced a file pdf.js cannot read`).toBeDefined();
        } else expect(['invalid-pdf', 'flatten-failed'], `${name}: ${result.code}`).toContain(result.code);
      }
    }
  });

  it('refuses an encrypted PDF before the library saves anything: the code is "encrypted" in both modes and no bytes are produced', async () => {
    const objects = [
      latin1('<< /Type /Catalog /Pages 2 0 R >>'), latin1('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'), latin1('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>'),
      latin1(`<< /Filter /Standard /V 1 /R 2 /O <${'00'.repeat(32)}> /U <${'00'.repeat(32)}> /P -4 >>`),
    ];
    const encrypted = latin1(assemble(objects, 1).toString('latin1').replace('/Root 1 0 R', `/Root 1 0 R /Encrypt 4 0 R /ID [<${'11'.repeat(16)}> <${'11'.repeat(16)}>]`));
    for (const flatten of [false, true]) {
      const result = await exportAnnotatedPdf(encrypted, everything(), { flatten, date: DATE });
      expect(result).toEqual({ ok: false, code: 'encrypted' });
    }
  });
});

/** Opt-in second opinions: they run when the tool is installed and are skipped (not failed) when it is not. */
const has = (tool: string, args: string[]): boolean => {
  const probe = spawnSync(tool, args, { encoding: 'utf8' });
  return probe.error === undefined && probe.status !== null;
};
const HAS_QPDF = has('qpdf', ['--version']);
const HAS_MUTOOL = has('mutool', ['-v']);

describe.skipIf(!HAS_QPDF && !HAS_MUTOOL)('export parse-back: structural checks with qpdf and mutool (when installed)', () => {
  it.each([false, true])('the structure of the export is accepted (flatten %s)', async (flatten) => {
    const out = await exportOk(rotatedPdf(), everything(), flatten);
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'ss-structural-')), 'out.pdf');
    writeFileSync(file, out);
    if (HAS_QPDF) {
      const result = spawnSync('qpdf', ['--check', file], { encoding: 'utf8' });
      expect(result.status === 0 || result.status === 3, result.stdout + result.stderr).toBe(true);
    }
    if (HAS_MUTOOL) {
      const result = spawnSync('mutool', ['info', file], { encoding: 'utf8' });
      expect(result.status, result.stdout + result.stderr).toBe(0);
    }
  });
});
