import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createWorkerPool } from '../../workers/worker-pool.js';
import type { WorkerPool, WorkerRunRequest, WorkerRunner } from '../../workers/worker-pool.js';
import { detectContentType } from './detect-type.js';
import { DOCUMENT_TEXT_MAX_CHARS } from './document-extract.js';
import { DOCUMENT_INPUT_LIMITS, DOCUMENT_MEMORY_MB, DOCUMENT_TIMEOUT_MS, createDocumentExtractor } from './document-extractor.js';
import type { DocumentOutcome, ExtractableType } from './document-extractor.js';
import { PDF_MAX_PAGES, pdfDateToIso, scanPdfStreams } from './pdf-extract.js';
import { buildFixturePdf, buildFlateBombPdf, buildManyPagesPdf } from './pdf-fixtures.js';
import { buildTestExtractionBundle, testExtractionCommand } from './test-extraction-bundle.js';

let bundle = '';
const pools: WorkerPool[] = [];
const root = (): string => mkdtempSync(path.join(os.tmpdir(), 'ss-doc-'));

beforeAll(async () => { bundle = await buildTestExtractionBundle(); }, 120_000);
afterAll(async () => { for (const pool of pools) await pool.shutdown(); });

async function setup(options: { timeoutMs?: number; kind?: string } = {}): Promise<{ run: (bytes: Buffer, name: string) => Promise<DocumentOutcome>; calls: WorkerRunRequest[]; workDir: string; pool: WorkerPool }> {
  const base = root();
  const pool = createWorkerPool({ scratchRoot: path.join(base, 'workers'), command: testExtractionCommand(bundle), crashBackoff: { baseMs: 1, maxMs: 5 }, size: 2 });
  await pool.start();
  pools.push(pool);
  const calls: WorkerRunRequest[] = [];
  const runner: WorkerRunner = { run: async (request, runOptions) => { calls.push(request); return pool.run(request, runOptions); }, shutdown: () => pool.shutdown() };
  const workDir = path.join(base, 'work');
  const extract = createDocumentExtractor({ workers: runner, workDir, ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }), ...(options.kind === undefined ? {} : { kind: options.kind }) });
  const run = (bytes: Buffer, name: string): Promise<DocumentOutcome> => {
    const detected = detectContentType(bytes.subarray(0, 8192), name, bytes.length > 8192);
    if (detected.kind === 'no-text' || detected.kind === 'unsupported') throw new Error(`not extractable: ${detected.kind}`);
    const type: ExtractableType = detected;
    return extract({ open: async (range) => Readable.from([range === undefined ? bytes : bytes.subarray(range.start, (range.end ?? bytes.length - 1) + 1)]), size: bytes.length, type });
  };
  return { run, calls, workDir, pool };
}

async function okOf(promise: Promise<DocumentOutcome>): Promise<Extract<DocumentOutcome, { ok: true }>['document']> {
  const outcome = await promise;
  if (!outcome.ok) throw new Error(`extraction failed: ${outcome.reason}`);
  return outcome.document;
}

describe('the document extractor (a real child process of the worker pool)', () => {
  it('has the limits it documents', () => {
    expect(DOCUMENT_MEMORY_MB).toBeGreaterThanOrEqual(256);
    expect(DOCUMENT_TIMEOUT_MS).toBeGreaterThanOrEqual(30_000);
    expect(DOCUMENT_INPUT_LIMITS.pdf).toBeGreaterThan(DOCUMENT_INPUT_LIMITS.html);
  });

  it('reads the text layer of a PDF with its page flags, title and dates, and leaves no file behind', async () => {
    const { run, calls, workDir, pool } = await setup();
    const pdf = buildFixturePdf({ pages: [{ text: ['Quarterly report', 'Revenue grew by twelve percent'] }, { image: true }, { text: ['Appendix', 'Zebra crossing data'] }], title: 'Report (final)', creationDate: "D:20240102030405+01'00'", modDate: 'D:20240301000000Z', flate: true });
    const document = await okOf(run(pdf, 'report.pdf'));
    expect(document).toMatchObject({ kind: 'pdf', pageCount: 3, pageFlags: ['text', 'awaiting-text-recognition', 'text'], title: 'Report (final)', truncated: false, created: '2024-01-02T02:04:05.000Z', modified: '2024-03-01T00:00:00.000Z' });
    expect(document.text).toContain('Quarterly report');
    expect(document.text).toContain('Revenue grew by twelve percent');
    expect(document.text).toContain('Zebra crossing data');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ kind: 'capture.extract-document', memoryLimitMb: DOCUMENT_MEMORY_MB, timeoutMs: DOCUMENT_TIMEOUT_MS });
    expect(pool.activePids()).toEqual([]);
    expect(readdirSync(workDir)).toEqual([]);
  }, 60_000);

  it('flags a PDF with no text layer at all (a scan or handwritten ink) and returns no text', async () => {
    const { run } = await setup();
    const document = await okOf(run(buildFixturePdf({ pages: [{ image: true }, { image: true }] }), 'scan.pdf'));
    expect(document.pageFlags).toEqual(['awaiting-text-recognition', 'awaiting-text-recognition']);
    expect(document.text).toBe('');
    expect(document.pageCount).toBe(2);
    expect(document.title).toBeNull();
    expect(document.created).toBeNull();
  }, 60_000);

  describe('hostile PDFs end in a closed reason, never a hang', () => {
    it('a truncated file is malformed', async () => {
      const { run } = await setup();
      const pdf = buildFixturePdf({ pages: [{ text: ['hello there'] }] });
      expect(await run(pdf.subarray(0, Math.floor(pdf.length / 2)), 'half.pdf')).toEqual({ ok: false, reason: 'malformed', retryable: false });
      expect(await run(Buffer.from('%PDF-1.4\nthis is not a pdf at all'), 'junk.pdf')).toEqual({ ok: false, reason: 'malformed', retryable: false });
    }, 60_000);

    it('a page count above the cap is refused before a page is read', async () => {
      const { run } = await setup();
      expect(await run(buildManyPagesPdf(PDF_MAX_PAGES + 1), 'many.pdf')).toEqual({ ok: false, reason: 'too-many-pages', retryable: false });
      // A tree that LIES about its count is read by what it holds (pdfjs walks the tree), so a one-page file with a huge /Count is just one page.
      const lie = await run(buildManyPagesPdf(1, 2_000_000_000), 'lie.pdf');
      expect(lie.ok && lie.document.pageCount).toBe(1);
    }, 60_000);

    it('a decompression bomb (a content stream that inflates to 300 MiB) is refused by the pre-scan', async () => {
      const { run, pool } = await setup();
      const bomb = buildFlateBombPdf(300 * 1024 * 1024);
      expect(bomb.length).toBeLessThan(2 * 1024 * 1024);
      const started = Date.now();
      expect(await run(bomb, 'bomb.pdf')).toEqual({ ok: false, reason: 'too-complex', retryable: false });
      expect(Date.now() - started).toBeLessThan(30_000);
      expect(pool.activePids()).toEqual([]);
    }, 90_000);

    it('a content stream under the stream ceiling is read, not refused', async () => {
      const { run } = await setup();
      const document = await okOf(run(buildFlateBombPdf(8 * 1024 * 1024), 'big-but-fine.pdf'));
      expect(document.pageFlags).toEqual(['awaiting-text-recognition']);
    }, 90_000);

    it('is killed at the wall-clock limit when a parse never ends (reason timeout, the process tree gone)', async () => {
      const { run, pool } = await setup({ timeoutMs: 1_500, kind: 'test.extract-spin' });
      const outcome = await run(buildFixturePdf({ pages: [{ text: ['hi there'] }] }), 'spin.pdf');
      expect(outcome).toEqual({ ok: false, reason: 'timeout', retryable: false });
      expect(pool.activePids()).toEqual([]);
    }, 60_000);

    it('reports an out-of-memory abort and a crash as what they are', async () => {
      const oom = await setup({ kind: 'test.extract-blow' });
      expect(await oom.run(buildFixturePdf({ pages: [{ text: ['hi there'] }] }), 'oom.pdf')).toEqual({ ok: false, reason: 'out-of-memory', retryable: false });
      const crash = await setup({ kind: 'test.extract-crash' });
      expect(await crash.run(buildFixturePdf({ pages: [{ text: ['hi there'] }] }), 'crash.pdf')).toEqual({ ok: false, reason: 'crashed', retryable: true });
    }, 120_000);

    it('refuses a file over the ceiling of its kind before any byte is copied', async () => {
      const { run, calls } = await setup();
      const big = Buffer.alloc(DOCUMENT_INPUT_LIMITS.html + 1, 0x20);
      big.write('<html>', 0);
      expect(await run(big, 'big.html')).toEqual({ ok: false, reason: 'too-large', retryable: false });
      expect(calls).toHaveLength(0);
    });
  });

  it('reads Markdown, plain text and code as written (BOM, CR and NUL-free), keeping the language of code', async () => {
    const { run } = await setup();
    expect(await okOf(run(Buffer.from('﻿# Title\r\n\r\nBody with **bold**\r\n'), 'a.md'))).toMatchObject({ kind: 'markdown', text: '# Title\n\nBody with **bold**\n', pageCount: null, pageFlags: null });
    expect(await okOf(run(Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]), 'latin.txt'))).toMatchObject({ kind: 'text', text: 'café\n' });
    expect(await okOf(run(Buffer.from('export const x = 1;\n'), 'x.ts'))).toMatchObject({ kind: 'code', language: 'ts', text: 'export const x = 1;\n' });
  }, 60_000);

  it('reads only a prefix of a text file longer than its ceiling and says so', async () => {
    const { run } = await setup();
    const long = Buffer.alloc(DOCUMENT_INPUT_LIMITS.text + 4096, 0x61);
    for (let i = 79; i < long.length; i += 80) long[i] = 0x0a;
    const document = await okOf(run(long, 'long.txt'));
    expect(document.truncated).toBe(true);
    expect(document.text.length).toBe(DOCUMENT_TEXT_MAX_CHARS);
  }, 60_000);

  it('reads an HTML article through Readability, and a page that is not an article through the whole body', async () => {
    const { run } = await setup();
    const filler = `<p>${'This is a long enough opening paragraph for the article extractor to choose it as content, with commas, and clauses, and more words. '.repeat(6)}</p>`;
    const article = await okOf(run(Buffer.from(`<!doctype html><html><head><title>Saved Article</title></head><body><article>${filler}<h2>Head</h2>${filler}</article><script>alert(1)</script></body></html>`), 'a.html'));
    expect(article).toMatchObject({ kind: 'html', title: 'Saved Article' });
    expect(article.text).toContain('## Head');
    expect(article.text).not.toContain('alert');
    const stub = await okOf(run(Buffer.from('<!doctype html><title>Tiny</title><body><p>Zebra stripes <a href="/rel">link</a></p><script>evil()</script></body>'), 'tiny.html'));
    expect(stub.title).toBe('Tiny');
    expect(stub.text).toContain('Zebra stripes');
    expect(stub.text).not.toContain('evil');
  }, 60_000);

  it('refuses an HTML bomb through the pre-scan', async () => {
    const { run } = await setup();
    expect(await run(Buffer.from(`<!doctype html><html><body>${'<div>'.repeat(2000)}x${'</div>'.repeat(2000)}</body></html>`), 'deep.html')).toEqual({ ok: false, reason: 'too-complex', retryable: false });
  }, 60_000);

  it('reads an eml through the pipeline parser: header block, then the body', async () => {
    const { run } = await setup();
    const eml = ['From: Ada Lovelace <ada@example.com>', 'To: bob@example.com', 'Subject: Engine notes', 'Date: Mon, 01 Jan 2024 10:00:00 +0000', 'Message-ID: <a@example.com>', 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', '', 'The analytical engine weaves algebraic patterns.', ''].join('\r\n');
    const document = await okOf(run(Buffer.from(eml), 'engine.eml'));
    expect(document).toMatchObject({ kind: 'eml', title: 'Engine notes', created: '2024-01-01T10:00:00.000Z' });
    expect(document.text).toContain('Ada Lovelace <ada@example.com>');
    expect(document.text).toContain('Engine notes');
    expect(document.text).toContain('bob@example.com');
    expect(document.text).toContain('The analytical engine weaves algebraic patterns.');
  }, 60_000);
});

describe('pdf-extract helpers', () => {
  it('reads PDF dates with and without zones and rejects nonsense', () => {
    expect(pdfDateToIso('D:20240102030405Z')).toBe('2024-01-02T03:04:05.000Z');
    expect(pdfDateToIso("D:20240102030405-05'00'")).toBe('2024-01-02T08:04:05.000Z');
    expect(pdfDateToIso('D:2024')).toBe('2024-01-01T00:00:00.000Z');
    expect(pdfDateToIso('yesterday')).toBeNull();
    expect(pdfDateToIso('D:00010101000000Z')).toBeNull();
    expect(pdfDateToIso(undefined)).toBeNull();
  });

  it('the stream pre-scan passes ordinary and damaged PDFs and refuses an over-ceiling stream', () => {
    expect(scanPdfStreams(buildFixturePdf({ pages: [{ text: ['x'] }], flate: true }))).toBe(true);
    expect(scanPdfStreams(Buffer.from('%PDF-1.4\n1 0 obj\n<< /Filter /FlateDecode /Length 5 >>\nstream\nnot zlib\nendstream\nendobj\n'))).toBe(true);
    expect(scanPdfStreams(Buffer.from('%PDF-1.4 stream without a dictionary'))).toBe(true);
    expect(scanPdfStreams(buildFlateBombPdf(1024 * 1024), 512 * 1024)).toBe(false);
    expect(scanPdfStreams(buildFlateBombPdf(1024 * 1024), 4 * 1024 * 1024, 512 * 1024)).toBe(false);
    expect(scanPdfStreams(buildFlateBombPdf(1024 * 1024), 4 * 1024 * 1024)).toBe(true);
    expect(existsSync(bundle)).toBe(true);
  });
});
