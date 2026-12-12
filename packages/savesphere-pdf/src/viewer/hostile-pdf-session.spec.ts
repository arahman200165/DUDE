import { deflateSync } from 'node:zlib';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildMiniPdf } from '../__fixtures__/mini-pdf.js';
import { hostilePdfCorpus, manyPages, truncations } from '../__fixtures__/hostile-pdfs.js';
import { PDF_ERROR_MESSAGES, mapPdfError } from './errors.js';
import type { PdfErrorKind } from './errors.js';
import { PdfDocumentSession, PdfOpenError, SESSION_LIMITS } from './session.js';
import type { PdfJsModule } from './types.js';

/**
 * Track B suite: hostile PDFs through the viewer's open path (32-SS4, Milestone 982, PD-225, PD-236). Every file of the corpus either opens or fails with a CLOSED kind and its fixed sentence (never the library's own
 * text), inside a wall-clock budget, and the document is opened with the hardened options: eval off, XFA off, no worker fetch, no scripting, an image-size ceiling. The Hub export twin is
 * `apps/hub/src/savesphere/pdf-export/hostile-pdf-export.spec.ts`.
 */
const KINDS: ReadonlySet<PdfErrorKind> = new Set(['password', 'invalid', 'missing', 'too-large', 'cancelled', 'unexpected']);
const SENTENCES: ReadonlySet<string> = new Set(Object.values(PDF_ERROR_MESSAGES));
const BUDGET_MS = 30_000;

let real: PdfJsModule;
/** A pdf.js whose `getDocument` records the parameters it was called with. */
const calls: Array<Record<string, unknown>> = [];
let spied: PdfJsModule;

beforeAll(async () => {
  const warn = console.warn;
  console.warn = () => undefined;
  try {
    real = (await import('pdfjs-dist/legacy/build/pdf.mjs')) as unknown as PdfJsModule;
    (globalThis as Record<string, unknown>)['pdfjsWorker'] ??= await import('pdfjs-dist/legacy/build/pdf.worker.mjs' as string);
  } finally {
    console.warn = warn;
  }
  spied = new Proxy(real, {
    get(target, prop, receiver) {
      if (prop === 'getDocument') return (params: Record<string, unknown>) => { calls.push({ ...params }); return (target.getDocument as (p: unknown) => unknown)(params); };
      return Reflect.get(target, prop, receiver);
    },
  });
});

const open = (bytes: Uint8Array) => PdfDocumentSession.open(spied, { bytes: new Uint8Array(bytes) });

describe('the viewer opens a document with the hardened options', () => {
  it('turns eval, XFA, the worker\'s own fetching and scripting off and caps the image size, for bytes and for a range source', async () => {
    calls.length = 0;
    const bytes = buildMiniPdf({ pages: [{ text: ['hello'] }] });
    const session = await open(bytes);
    await session.destroy();
    const range = await PdfDocumentSession.open(spied, { range: { length: bytes.length, initialData: bytes, readRange: async (b, e) => bytes.slice(b, e) } });
    await range.destroy();
    expect(calls).toHaveLength(2);
    for (const params of calls) {
      expect(params).toMatchObject({ isEvalSupported: false, enableXfa: false, useWorkerFetch: false, maxImageSize: SESSION_LIMITS.maxImagePixels });
      expect(params['enableScripting']).toBeFalsy();
      expect(params['scriptingManager']).toBeUndefined();
      expect(params['stopAtErrors']).toBe(false);
      expect(params['verbosity']).toBe(0);
    }
    expect(calls[1]).toMatchObject({ disableAutoFetch: true });
  });
});

describe('hostile PDFs: a document or a closed error, inside the budget, never the library\'s own text', () => {
  const corpus = [...hostilePdfCorpus((data) => deflateSync(data, { level: 9 })), ...truncations(buildMiniPdf({ pages: [{ text: ['Truncated one'] }, { text: ['Truncated two'] }] }))];
  it.each(corpus.map((entry) => [entry.name, entry] as const))('%s', async (_name, entry) => {
    const started = Date.now();
    let outcome: 'opened' | PdfErrorKind;
    try {
      const session = await open(entry.bytes());
      try {
        outcome = 'opened';
        expect(session.numPages).toBeGreaterThanOrEqual(1);
        expect(session.numPages).toBeLessThanOrEqual(SESSION_LIMITS.maxPages);
        // reading the first page's geometry and text must not hang or throw something unmapped either
        const geometry = await session.getGeometry(0).catch((e: unknown) => e);
        if (!(geometry instanceof Error)) {
          for (const n of geometry.view) expect(Number.isFinite(n), `${entry.name}: view ${geometry.view.join(',')}`).toBe(true);
        } else {
          expect(KINDS.has(mapPdfError(geometry).kind)).toBe(true);
        }
        await session.getPageText(0).catch((e: unknown) => expect(KINDS.has(mapPdfError(e).kind)).toBe(true));
      } finally {
        await session.destroy();
      }
    } catch (error) {
      expect(error, `${entry.name} threw something that is not a PdfOpenError`).toBeInstanceOf(PdfOpenError);
      const detail = (error as PdfOpenError).detail;
      expect(KINDS.has(detail.kind)).toBe(true);
      expect(SENTENCES.has(detail.message), 'a fixed sentence').toBe(true);
      expect(detail.message).not.toMatch(/Invalid PDF structure|Object\.|at |\.mjs|Error:/);
      outcome = detail.kind;
    }
    expect(Date.now() - started, `${entry.name} -> ${outcome}`).toBeLessThan(BUDGET_MS);
  }, 60_000);

  it('files that cannot be documents are refused as damaged, not shown', async () => {
    for (const needle of ['header only', 'header followed by binary noise', 'truncated at 5 percent']) {
      const entry = corpus.find((e) => e.name.includes(needle))!;
      const error = await open(entry.bytes()).catch((e: unknown) => e);
      expect(error, needle).toBeInstanceOf(PdfOpenError);
      expect((error as PdfOpenError).detail.kind, needle).toBe('invalid');
    }
  });

  it('a document with more pages than the viewer opens is refused as too large, before any page is read', async () => {
    const error = await open(manyPages(SESSION_LIMITS.maxPages + 1)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PdfOpenError);
    expect((error as PdfOpenError).detail.kind).toBe('too-large');
    expect((error as PdfOpenError).detail.message).toBe(PDF_ERROR_MESSAGES['too-large']);
  }, 60_000);

  it('JavaScript and Launch actions and an embedded executable are inert: the page opens and reads, and nothing but the text layer is touched', async () => {
    for (const needle of ['JavaScript and Launch', 'embedded executable']) {
      const entry = corpus.find((e) => e.name.includes(needle))!;
      const session = await open(entry.bytes());
      try {
        expect(await session.getPageText(0)).toContain('Hostile but readable');
      } finally {
        await session.destroy();
      }
    }
    expect(calls.at(-1)!['enableScripting']).toBeFalsy();
  });
});
