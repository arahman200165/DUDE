import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildMiniPdf } from '../__fixtures__/mini-pdf.js';
import { normalizeRotation, pageToViewport, pageTransform, viewportToPage } from './coordinates.js';
import { mapPdfError } from './errors.js';
import { PdfDocumentSession, PdfOpenError } from './session.js';
import type { PdfJsModule } from './types.js';

let pdfjs: PdfJsModule;

beforeAll(async () => {
  // pdf.js's legacy build runs on Node without a canvas; the worker is the "fake worker" module, as in the Hub's extractor. It logs a canvas warning once: silenced here.
  const warn = console.warn;
  console.warn = () => undefined;
  try {
    pdfjs = (await import('pdfjs-dist/legacy/build/pdf.mjs')) as unknown as PdfJsModule;
    (globalThis as Record<string, unknown>)['pdfjsWorker'] ??= await import('pdfjs-dist/legacy/build/pdf.worker.mjs' as string);
  } finally {
    console.warn = warn;
  }
});

const open = (bytes: Uint8Array) => PdfDocumentSession.open(pdfjs, { bytes: bytes.slice() });

describe('PdfDocumentSession over the legacy pdf.js build (Milestone 977)', () => {
  it('opens a document, reads page geometry and the text of each page as the viewer searches it', async () => {
    const session = await open(buildMiniPdf({ pages: [{ text: ['Hello world', 'second line'] }, { text: ['Page two text'] }, { width: 400, height: 300 }] }));
    try {
      expect(session.numPages).toBe(3);
      expect(await session.getGeometry(0)).toMatchObject({ view: [0, 0, 612, 792], rotate: 0 });
      expect(await session.getGeometry(2)).toMatchObject({ view: [0, 0, 400, 300] });
      const text = await session.getPageText(0);
      expect(text).toContain('Hello world');
      expect(text).toContain('second line');
      expect(await session.getPageText(1)).toContain('Page two text');
      expect(await session.getPageText(2)).toBe('');
      const index = await session.getPageTextIndex(0);
      expect(index.itemStarts.length).toBe(index.itemLengths.length);
      expect(index.text.slice(index.itemStarts[0], index.itemStarts[0] + index.itemLengths[0])).toBe('Hello world');
    } finally {
      await session.destroy();
    }
  });

  it('maps the outline to pages, with children, and resolves explicit destinations', async () => {
    const session = await open(buildMiniPdf({
      pages: [{ text: ['one'] }, { text: ['two'] }, { text: ['three'] }],
      outline: [{ title: 'Intro', page: 0 }, { title: 'Middle', page: 1, children: [{ title: 'Deep', page: 2 }] }],
    }));
    try {
      const outline = await session.outline();
      expect(outline.map((n) => [n.title, n.pageIndex, n.level])).toEqual([['Intro', 0, 0], ['Middle', 1, 0]]);
      expect(outline[1].children.map((n) => [n.title, n.pageIndex, n.level, n.id])).toEqual([['Deep', 2, 1, '1.0']]);
      expect(outline[0].target).toMatchObject({ pageIndex: 0, x: 72, y: 700, fit: 'XYZ' });
      expect(await session.resolveDestination([1, { name: 'Fit' }])).toMatchObject({ pageIndex: 1, fit: 'Fit' });
      expect(await session.resolveDestination([99, { name: 'Fit' }])).toBeNull();
      expect(await session.resolveDestination('no-such-name')).toBeNull();
    } finally {
      await session.destroy();
    }
  });

  it('has no outline for a document without one', async () => {
    const session = await open(buildMiniPdf({ pages: [{ text: ['x'] }] }));
    try {
      expect(await session.outline()).toEqual([]);
    } finally {
      await session.destroy();
    }
  });

  it('refuses a password-protected file with the password kind and a fixed sentence', async () => {
    const bytes = new Uint8Array(readFileSync(new URL('../__fixtures__/encrypted-aes256.pdf', import.meta.url)));
    const error = await open(bytes).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PdfOpenError);
    expect((error as PdfOpenError).detail).toEqual({ kind: 'password', message: 'This PDF is password-protected; remove the password first.' });
  });

  it('refuses hostile and damaged input cleanly, never leaking the library message', async () => {
    for (const bytes of [new TextEncoder().encode('this is not a pdf at all'), new Uint8Array(0), new Uint8Array(4096).fill(0x25), new TextEncoder().encode('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer << /Root 1 0 R >>\n%%EOF')]) {
      const error = await open(bytes).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(PdfOpenError);
      const detail = (error as PdfOpenError).detail;
      expect(['invalid', 'unexpected', 'missing']).toContain(detail.kind);
      expect(detail.message).not.toMatch(/Invalid PDF structure|Object\.|at /);
    }
  });

  it('gives the same user-space transform as the pdf.js viewport for every page /Rotate and viewer rotation, and the mapping inverts', async () => {
    const session = await open(buildMiniPdf({ pages: [{ text: ['a'], width: 600, height: 400 }, { text: ['b'], rotate: 90, width: 500, height: 300 }, { text: ['c'], rotate: 270 }] }));
    try {
      for (const pageIndex of [0, 1, 2]) {
        const page = await session.getPage(pageIndex);
        const geometry = session.geometryOf(page);
        for (const viewRotation of [0, 90, 180, 270]) {
          for (const scale of [0.5, 1, 1.5 * (96 / 72)]) {
            const viewport = page.getViewport({ scale, rotation: normalizeRotation(page.rotate + viewRotation) });
            const transform = pageTransform(geometry, scale, viewRotation);
            expect(transform.width).toBeCloseTo(viewport.width, 6);
            expect(transform.height).toBeCloseTo(viewport.height, 6);
            for (const point of [[0, 0], [100, 50], [geometry.view[2], geometry.view[3]], [37.5, 301.25]] as const) {
              const expected = viewport.convertToViewportPoint(point[0], point[1]);
              const got = pageToViewport(transform, point);
              expect(got[0]).toBeCloseTo(expected[0], 6);
              expect(got[1]).toBeCloseTo(expected[1], 6);
              const back = viewportToPage(transform, got);
              expect(back[0]).toBeCloseTo(point[0], 6);
              expect(back[1]).toBeCloseTo(point[1], 6);
              const pdfPoint = viewport.convertToPdfPoint(got[0], got[1]);
              expect(back[0]).toBeCloseTo(pdfPoint[0], 6);
              expect(back[1]).toBeCloseTo(pdfPoint[1], 6);
            }
          }
        }
      }
    } finally {
      await session.destroy();
    }
  });

  it('maps pdf.js exception names to closed kinds', () => {
    expect(mapPdfError({ name: 'PasswordException' }).kind).toBe('password');
    expect(mapPdfError({ name: 'InvalidPDFException', message: 'secret internals' }).message).not.toContain('secret');
    expect(mapPdfError({ name: 'MissingPDFException' }).kind).toBe('missing');
    expect(mapPdfError({ name: 'RenderingCancelledException' }).kind).toBe('cancelled');
    expect(mapPdfError(new Error('boom')).kind).toBe('unexpected');
    expect(mapPdfError(null).kind).toBe('unexpected');
  });
});
