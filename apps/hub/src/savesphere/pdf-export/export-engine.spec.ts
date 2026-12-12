import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { assemble, buildFixturePdf, buildFlateBombPdf, buildManyPagesPdf } from '../processing/pdf-fixtures.js';
import { EXPORT_MAX_PAGES, EXPORT_MAX_PDF_BYTES, exportAnnotatedPdf } from './export-engine.js';
import type { ExportPlan, PlanPage } from './export-types.js';

const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const latin1 = (text: string): Buffer => Buffer.from(text, 'latin1');
const DATE = new Date('2026-12-11T10:00:00Z');

const emptyPage = (pageIndex: number, part: Partial<PlanPage> = {}): PlanPage => ({ pageIndex, markup: [], notes: [], textBoxes: [], ink: [], ...part });
const planOf = (...pages: PlanPage[]): ExportPlan => ({
  pages,
  annotations: pages.reduce((n, p) => n + p.markup.length + p.notes.length + p.textBoxes.length + p.ink.length, 0),
  skipped: 0,
});
/** One of everything on page 0 of a 612x792 page. */
const fullPlan = (): ExportPlan => planOf(emptyPage(0, {
  markup: [
    { id: 'h1', kind: 'highlight', quads: [[72, 720, 200, 720, 72, 706, 200, 706]], color: '#ffeb3b', comment: 'check this' },
    { id: 'u1', kind: 'underline', quads: [[72, 700, 200, 700, 72, 686, 200, 686]], color: '#2196f3' },
    { id: 's1', kind: 'strikeout', quads: [[72, 680, 200, 680, 72, 666, 200, 666]], color: '#f44336' },
  ],
  notes: [{ id: 'n1', point: [300, 500], text: 'a (note) with \\ odd é chars', color: '#ffeb3b' }],
  textBoxes: [{ id: 't1', x: 100, y: 400, width: 200, height: 60, fontSize: 12, text: 'Hello box, this wraps across a few lines of text', color: '#000000' }],
  ink: [{ id: 'k1', size: 3, color: '#ff0000', highlighter: false, points: [[100, 100], [150, 140], [200, 100], [250, 160]] }, { id: 'k2', size: 12, color: '#ffff00', highlighter: true, points: [[100, 300], [300, 300]] }],
}));

type Pdfjs = typeof import('pdfjs-dist/legacy/build/pdf.mjs');
interface ReadAnnotation { subtype: string; contentsObj?: { str: string }; quadPoints?: ArrayLike<number>; inkLists?: Array<Array<{ x: number; y: number }>>; titleObj?: { str: string }; color?: Uint8ClampedArray | number[] | null; rect: number[] }
async function readPdf(bytes: Uint8Array): Promise<{ pages: Array<{ annotations: ReadAnnotation[]; text: string; rotate: number }>; numPages: number }> {
  const pdfjs: Pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  (globalThis as Record<string, unknown>)['pdfjsWorker'] ??= await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), disableFontFace: true, useSystemFonts: false, useWorkerFetch: false, enableXfa: false, verbosity: 0 });
  const doc = await task.promise;
  const pages: Array<{ annotations: ReadAnnotation[]; text: string; rotate: number }> = [];
  for (let n = 1; n <= doc.numPages; n += 1) {
    const page = await doc.getPage(n);
    const annotations = (await page.getAnnotations()) as unknown as ReadAnnotation[];
    const content = await page.getTextContent();
    pages.push({ annotations, text: content.items.map((item) => ('str' in item ? item.str : '')).join(' '), rotate: page.rotate });
  }
  const numPages = doc.numPages;
  await task.destroy();
  return { pages, numPages };
}

async function exportOk(input: Uint8Array, plan: ExportPlan, flatten = false): Promise<Extract<Awaited<ReturnType<typeof exportAnnotatedPdf>>, { ok: true }>> {
  const result = await exportAnnotatedPdf(input, plan, { flatten, date: DATE, author: 'Tester' });
  if (!result.ok) throw new Error(`export refused: ${result.code}`);
  return result;
}

const base = (): Buffer => buildFixturePdf({ pages: [{ text: ['Alpha line one', 'Beta line two'] }, { text: ['Second page text'] }], title: 'Doc' });

describe('exportAnnotatedPdf: real annotations (incremental update)', () => {
  it('appends to the original, which stays a byte prefix with an unchanged SHA-256', async () => {
    const input = base();
    const before = sha(input);
    const result = await exportOk(input, fullPlan());
    expect(sha(input)).toBe(before);
    expect(result.bytes.length).toBeGreaterThan(input.length);
    expect(Buffer.from(result.bytes.subarray(0, input.length)).equals(input)).toBe(true);
    expect(result.flattened).toBe(false);
    expect(result.written).toBe(7);
    expect(result.pages).toBe(2);
  });

  it('writes every annotation type so a second reader (pdf.js) parses it back', async () => {
    const { bytes } = await exportOk(base(), fullPlan());
    const read = await readPdf(bytes);
    expect(read.numPages).toBe(2);
    const subtypes = read.pages[0]!.annotations.map((a) => a.subtype).sort();
    expect(subtypes).toEqual(['FreeText', 'Highlight', 'Ink', 'Ink', 'Popup', 'Popup', 'StrikeOut', 'Text', 'Underline'].sort());
    const byType = (type: string): ReadAnnotation[] => read.pages[0]!.annotations.filter((a) => a.subtype === type);
    expect(byType('Highlight')[0]!.contentsObj?.str).toBe('check this');
    expect(Array.from(byType('Highlight')[0]!.quadPoints ?? [])).toEqual([72, 720, 200, 720, 72, 706, 200, 706]);
    expect(byType('Text')[0]!.contentsObj?.str).toBe('a (note) with \\ odd é chars');
    expect(byType('FreeText')[0]!.contentsObj?.str).toContain('Hello box');
    const inks = byType('Ink');
    expect(inks.map((a) => a.inkLists?.[0]?.length).every((n) => (n ?? 0) >= 2)).toBe(true);
    expect(read.pages[1]!.annotations).toEqual([]);
    expect(read.pages[0]!.text).toContain('Alpha line one');
  });

  it('keeps the text extractable and the page count', async () => {
    const { bytes } = await exportOk(base(), fullPlan());
    const read = await readPdf(bytes);
    expect(read.pages[1]!.text).toContain('Second page text');
  });

  it('is deterministic for a pinned date and author', async () => {
    const a = await exportOk(base(), fullPlan());
    const b = await exportOk(base(), fullPlan());
    expect(sha(a.bytes)).toBe(sha(b.bytes));
  });

  it('renders non-Latin text-box text as "?" with a warning, and keeps the full text in Contents', async () => {
    const plan = planOf(emptyPage(0, { textBoxes: [{ id: 't9', x: 100, y: 400, width: 200, height: 60, fontSize: 12, text: 'Latin 日本語', color: '#000000' }] }));
    const result = await exportOk(base(), plan);
    expect(result.warnings).toEqual([{ code: 'unsupported-text', id: 't9' }]);
    const read = await readPdf(result.bytes);
    expect(read.pages[0]!.annotations.find((a) => a.subtype === 'FreeText')?.contentsObj?.str).toBe('Latin 日本語');
  });

  it('reports a page that is not in the file and writes the rest', async () => {
    const plan = planOf(emptyPage(0, { notes: [{ id: 'n1', point: [10, 10], text: 'x', color: '#ffeb3b' }] }), emptyPage(9, { notes: [{ id: 'n2', point: [10, 10], text: 'y', color: '#ffeb3b' }] }));
    const result = await exportOk(base(), plan);
    expect(result.warnings).toContainEqual({ code: 'page-out-of-range', id: '9' });
    expect(result.written).toBe(1);
  });
});

/** A one-page PDF with a custom page dictionary tail, optional pages-tree extras and extra objects (numbered from 6). */
function customPdf(options: { pageExtra?: string; pagesExtra?: string; extra?: string[]; rotate?: number }): Buffer {
  const objects: Buffer[] = [];
  objects.push(latin1('<< /Type /Catalog /Pages 2 0 R >>')); // 1
  objects.push(latin1(`<< /Type /Pages /Kids [3 0 R] /Count 1 ${options.pagesExtra ?? ''} >>`)); // 2
  objects.push(latin1(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ${options.rotate === undefined ? '' : `/Rotate ${options.rotate}`} /Contents 4 0 R ${options.pageExtra ?? ''} >>`)); // 3
  const content = 'BT /F1 12 Tf 72 720 Td (Hello custom) Tj ET\n';
  objects.push(latin1(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`)); // 4
  objects.push(latin1('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')); // 5
  for (const body of options.extra ?? []) objects.push(latin1(body));
  return assemble(objects, 1);
}

describe('exportAnnotatedPdf: page shapes', () => {
  const notePlan = (): ExportPlan => planOf(emptyPage(0, { notes: [{ id: 'n1', point: [100, 100], text: 'note', color: '#ffeb3b' }], ink: [{ id: 'k', size: 3, color: '#000000', highlighter: false, points: [[96, 96], [192, 192]] }] }));

  it('keeps a page\'s existing /Annots and adds to them', async () => {
    const pdf = customPdf({ pageExtra: '/Annots [6 0 R]', extra: ['<< /Type /Annot /Subtype /Square /Rect [10 10 50 50] /C [1 0 0] /Contents (mine) >>'] });
    const { bytes } = await exportOk(pdf, notePlan());
    const read = await readPdf(bytes);
    const kinds = read.pages[0]!.annotations.map((a) => a.subtype);
    expect(kinds).toContain('Square');
    expect(kinds).toContain('Text');
    expect(kinds).toContain('Ink');
  });

  it('works on a page that inherits Resources, and with /Rotate 90', async () => {
    const pdf = customPdf({ pagesExtra: '/Resources << /Font << /F1 5 0 R >> >>', rotate: 90 });
    const { bytes } = await exportOk(pdf, notePlan());
    const read = await readPdf(bytes);
    expect(read.pages[0]!.rotate).toBe(90);
    expect(read.pages[0]!.annotations.map((a) => a.subtype)).toContain('Ink');
    expect(read.pages[0]!.text).toContain('Hello custom');
  });

  it('writes a text box when the page inherits its Resources (the font is the annotation\'s own)', async () => {
    const pdf = customPdf({ pagesExtra: '/Resources << /Font << /F1 5 0 R >> >>' });
    const plan = planOf(emptyPage(0, { textBoxes: [{ id: 't', x: 50, y: 300, width: 150, height: 40, fontSize: 11, text: 'boxed', color: '#000000' }] }));
    const { bytes } = await exportOk(pdf, plan);
    const read = await readPdf(bytes);
    expect(read.pages[0]!.annotations.find((a) => a.subtype === 'FreeText')?.contentsObj?.str).toBe('boxed');
  });
});

describe('exportAnnotatedPdf: Flatten', () => {
  it('burns the annotations into the page, drops /Annots and keeps the text extractable', async () => {
    const input = base();
    const result = await exportOk(input, fullPlan(), true);
    expect(result.flattened).toBe(true);
    const read = await readPdf(result.bytes);
    expect(read.pages[0]!.annotations).toEqual([]);
    expect(read.pages[0]!.text).toContain('Alpha line one');
    expect(read.pages[0]!.text).toContain('Hello box');
    expect(Buffer.from(result.bytes).includes('/Annots')).toBe(false);
    expect(Buffer.from(result.bytes.subarray(0, input.length)).equals(input)).toBe(false);
  });

  it('also burns the annotations the file already had, and keeps the ones it cannot burn (a link)', async () => {
    const pdf = customPdf({
      pageExtra: '/Annots [6 0 R 8 0 R]',
      extra: [
        '<< /Type /Annot /Subtype /Square /Rect [10 10 50 50] /C [1 0 0] /AP << /N 7 0 R >> >>',
        '<< /Type /XObject /Subtype /Form /BBox [0 0 40 40] /Length 22 >>\nstream\n1 0 0 rg 0 0 40 40 re f\nendstream',
        '<< /Type /Annot /Subtype /Link /Rect [10 100 80 120] /A << /S /URI /URI (https://example.com) >> >>',
      ],
    });
    const { bytes, warnings } = await exportOk(pdf, planOf(emptyPage(0, { notes: [{ id: 'n', point: [100, 100], text: 'x', color: '#ffeb3b' }] })), true);
    const read = await readPdf(bytes);
    expect(read.pages[0]!.annotations.map((a) => a.subtype)).toEqual(['Link']);
    expect(warnings.filter((w) => w.code === 'no-appearance')).toEqual([]);
  });

  it('does not collide XObject names when pages share one inherited /Resources', async () => {
    const objects: Buffer[] = [
      latin1('<< /Type /Catalog /Pages 2 0 R >>'),
      latin1('<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /Resources << /Font << /F1 5 0 R >> >> >>'),
      latin1('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>'),
      latin1('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>'),
      latin1('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'),
    ];
    const pdf = assemble(objects, 1);
    const plan = planOf(
      emptyPage(0, { notes: [{ id: 'a', point: [10, 10], text: 'a', color: '#ffeb3b' }], ink: [{ id: 'k0', size: 3, color: '#ff0000', highlighter: false, points: [[10, 10], [50, 50]] }] }),
      emptyPage(1, { ink: [{ id: 'k1', size: 3, color: '#0000ff', highlighter: false, points: [[10, 10], [50, 50]] }] }),
    );
    const { bytes } = await exportOk(pdf, plan, true);
    const read = await readPdf(bytes);
    expect(read.numPages).toBe(2);
    expect(read.pages.every((p) => p.annotations.length === 0)).toBe(true);
  });
});

describe('exportAnnotatedPdf: refusals are values with closed codes', () => {
  const plan = (): ExportPlan => planOf(emptyPage(0, { notes: [{ id: 'n', point: [10, 10], text: 'x', color: '#ffeb3b' }] }));
  const code = async (bytes: Uint8Array, p: ExportPlan = plan(), flatten = false): Promise<string> => {
    const result = await exportAnnotatedPdf(bytes, p, { flatten, date: DATE });
    return result.ok ? 'ok' : result.code;
  };

  it('refuses an encrypted PDF first, whether or not the library can open it', async () => {
    const objects: Buffer[] = [
      latin1('<< /Type /Catalog /Pages 2 0 R >>'),
      latin1('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'),
      latin1('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>'),
      latin1(`<< /Filter /Standard /V 1 /R 2 /O <${'00'.repeat(32)}> /U <${'00'.repeat(32)}> /P -4 >>`),
    ];
    const plain = assemble(objects, 1).toString('latin1').replace('/Root 1 0 R', `/Root 1 0 R /Encrypt 4 0 R /ID [<${'11'.repeat(16)}> <${'11'.repeat(16)}>]`);
    const encrypted = latin1(plain);
    expect(await code(encrypted)).toBe('encrypted');
    expect(await code(encrypted, plan(), true)).toBe('encrypted');
  });

  it('refuses files that are not PDFs, damaged files and empty plans', async () => {
    expect(await code(Buffer.from('not a pdf at all'))).toBe('invalid-pdf');
    expect(await code(Buffer.alloc(0))).toBe('invalid-pdf');
    const truncated = base().subarray(0, 120);
    expect(await code(truncated)).toBe('invalid-pdf');
    expect(await code(base(), { pages: [], annotations: 0, skipped: 0 })).toBe('no-annotations');
  });

  it('refuses a damaged cross-reference (never crashes), and a bad startxref for the incremental update', async () => {
    const pdf = base().toString('latin1');
    const broken = latin1(pdf.replace(/startxref\n\d+/, 'startxref\n99999999'));
    expect(['invalid-pdf', 'ok']).toContain(await code(broken, plan(), true));
    expect(await code(broken)).toBe('invalid-pdf');
    const hybrid = latin1(pdf.replace('/Size ', '/XRefStm 5 /Size '));
    expect(['invalid-pdf', 'ok']).toContain(await code(hybrid));
  });

  it('refuses a decompression bomb, too many pages and an oversized file', async () => {
    expect(await code(buildFlateBombPdf(400 * 1024 * 1024))).toBe('invalid-pdf');
    expect(await code(buildManyPagesPdf(EXPORT_MAX_PAGES + 1))).toBe('too-many-pages');
    expect(await code(Buffer.alloc(EXPORT_MAX_PDF_BYTES + 1, 0x20))).toBe('too-large');
  }, 120_000);

  it('survives hostile bytes with a clean code', async () => {
    const hostile: Buffer[] = [
      latin1('%PDF-1.7\n' + 'x'.repeat(2000)),
      latin1('%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 1 0 R >>\nendobj\ntrailer\n<< /Root 1 0 R >>\nstartxref\n0\n%%EOF'),
      latin1('%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [2 0 R] /Count 1 >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF'),
      Buffer.concat([latin1('%PDF-1.4\n'), Buffer.from([0, 255, 254, 253, 0, 1, 2, 3])]),
    ];
    const allowed = new Set(['invalid-pdf', 'encrypted', 'too-large', 'too-many-pages', 'flatten-failed']);
    for (const bytes of hostile) {
      for (const flatten of [false, true]) expect(allowed.has(await code(bytes, plan(), flatten))).toBe(true);
    }
  });
});

/** Opt-in second opinion (never part of the default run): `DUDE_PDF_QPDF=1` with `qpdf` on PATH checks both outputs structurally. */
describe.skipIf(process.env['DUDE_PDF_QPDF'] !== '1')('exportAnnotatedPdf: qpdf --check (opt-in)', () => {
  it.each([false, true])('qpdf accepts the output (flatten %s)', async (flatten) => {
    const { bytes } = await exportOk(base(), fullPlan(), flatten);
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'ss-qpdf-')), 'out.pdf');
    writeFileSync(file, bytes);
    const result = spawnSync('qpdf', ['--check', file], { encoding: 'utf8' });
    expect(result.status === 0 || result.status === 3, result.stdout + result.stderr).toBe(true);
  });
});
