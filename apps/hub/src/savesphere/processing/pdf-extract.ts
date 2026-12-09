import { constants, inflateSync } from 'node:zlib';

/**
 * Text extraction from the TEXT LAYER of a PDF (32-SS3, Milestone 917, PD-198), `pdfjs-dist` (Apache-2.0, the `legacy` build, which runs on Node 24 without a canvas). It runs ONLY inside the
 * document worker (`document-worker.ts`): a child process of the worker pool with a heap ceiling, an allowlisted environment and the parent's wall-clock kill. The Hub process never imports it.
 *
 * What is switched off, and why: there is no `isEvalSupported` option to set (6.x removed it: the built library holds no `eval` or `new Function`, checked on the shipped files), `disableFontFace` and `useSystemFonts: false` (fonts are never loaded or installed: text comes from the
 * glyph-to-Unicode maps inside the file), `useWorkerFetch: false` and no `cMapUrl`/`standardFontDataUrl` (nothing is fetched, from the network or the disk: a CJK file that relies on a predefined
 * CMap loses those characters, which is recorded as a known limit), `verbosity: 0`, `enableXfa: false`, `disableAutoFetch` and `disableStream` (the data is the one buffer handed in), and `pdfjsWorker`
 * is the bundled worker module (the "fake worker" path), so no file is resolved at run time.
 *
 * The limits that make a hostile file a closed refusal and not a hang: a page cap (`PDF_MAX_PAGES`, checked on the declared count before any page is read), a text cap (`PDF_MAX_TEXT_CHARS`; pages
 * after it are flagged `not-read` and the result is `truncated`), and a linear pre-scan (`scanPdfStreams`) that inflates every non-image Flate stream with a per-stream and a total output ceiling,
 * which refuses a decompression bomb (`too-complex`) before pdfjs would grow a buffer for it. A heap ceiling does not bound the typed arrays a bomb needs, so this scan is the first line; the
 * parent's wall-clock kill and the heap ceiling are the second (a stream the scan cannot see, such as one behind an ASCII filter, ends in `timeout` or `out-of-memory`).
 */
export const PDF_MAX_PAGES = 1000;
export const PDF_MAX_TEXT_CHARS = 2 * 1024 * 1024;
export const PDF_STREAM_INFLATE_MAX_BYTES = 64 * 1024 * 1024;
export const PDF_TOTAL_INFLATE_MAX_BYTES = 256 * 1024 * 1024;
/** A page with fewer non-space characters than this has no text layer worth indexing (a page number on a scan is not one). */
export const PDF_MIN_PAGE_CHARS = 3;

export type PdfPageFlag = 'text' | 'awaiting-text-recognition' | 'not-read' | 'unreadable';
export type PdfFailure = 'encrypted' | 'malformed' | 'too-many-pages' | 'too-complex';

export interface PdfExtraction {
  pageCount: number;
  pageFlags: PdfPageFlag[];
  /** Page texts in order, empty for a page without text; joined by the caller. */
  pages: string[];
  title: string | null;
  /** ISO instants from the Info dictionary, or null. */
  created: string | null;
  modified: string | null;
  truncated: boolean;
}

export type PdfResult = ({ ok: true } & PdfExtraction) | { ok: false; reason: PdfFailure };

const latin1 = (bytes: Uint8Array, from: number, to: number): string => Buffer.from(bytes.buffer, bytes.byteOffset + from, to - from).toString('latin1');

/**
 * Inflates every non-image Flate stream with a ceiling per stream and a total. A stream whose dictionary is not in the 2 KiB before the `stream` keyword, or whose data does not inflate (a
 * damaged stream), is left to pdfjs. Returns false when a ceiling is exceeded.
 */
export function scanPdfStreams(bytes: Uint8Array, perStreamMax = PDF_STREAM_INFLATE_MAX_BYTES, totalMax = PDF_TOTAL_INFLATE_MAX_BYTES): boolean {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let total = 0;
  let at = 0;
  for (;;) {
    const keyword = buffer.indexOf('stream', at, 'latin1');
    if (keyword < 0) return true;
    at = keyword + 6;
    if (keyword >= 3 && buffer.toString('latin1', keyword - 3, keyword) === 'end') continue; // "endstream"
    const dictStart = Math.max(0, keyword - 2048);
    const before = latin1(bytes, dictStart, keyword);
    const open = before.lastIndexOf('<<');
    if (open < 0) continue;
    const dict = before.slice(open);
    if (!/\/(?:FlateDecode|Fl)\b/.test(dict) || /\/Subtype\s*\/Image\b/.test(dict)) continue;
    let start = at;
    if (buffer[start] === 0x0d) start += 1;
    if (buffer[start] === 0x0a) start += 1;
    let end = buffer.indexOf('endstream', start, 'latin1');
    if (end < 0) end = buffer.length;
    try {
      const out = inflateSync(buffer.subarray(start, end), { maxOutputLength: Math.min(perStreamMax, Math.max(1, totalMax - total)), finishFlush: constants.Z_SYNC_FLUSH /* a cut or padded stream still yields what it holds */ });
      total += out.length;
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === 'ERR_BUFFER_TOO_LARGE') return false;
      // A damaged stream is pdfjs's to report.
    }
    at = Math.max(at, end);
  }
}

/** A PDF date (`D:YYYYMMDDHHmmSS` with an optional zone) as an ISO instant, or null. */
export function pdfDateToIso(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const match = /^D?:?(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?(?:Z|([+-])(\d{2})'?(\d{2})?'?)?/.exec(value.trim());
  if (match === null) return null;
  const [, y, mo = '01', d = '01', h = '00', mi = '00', s = '00', sign, zh = '00', zm = '00'] = match;
  let ms = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
  if (sign !== undefined) ms -= (sign === '+' ? 1 : -1) * (Number(zh) * 60 + Number(zm)) * 60_000;
  const date = new Date(ms);
  if (Number.isNaN(ms) || date.getUTCFullYear() < 1980 || date.getUTCFullYear() > 2200) return null;
  return date.toISOString();
}

interface TextItem { str?: unknown; hasEOL?: unknown }

function pageText(items: readonly TextItem[]): string {
  let out = '';
  for (const item of items) {
    if (typeof item.str !== 'string') continue;
    out += item.str;
    if (item.hasEOL === true) out += '\n';
  }
  return out.replace(/\r/g, '').split('\n').map((line) => line.replace(/[ \t\u00a0]+/g, ' ').trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

const nonSpace = (text: string): number => text.replace(/\s/g, '').length;
const cleanTitle = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const text = value.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim();
  return text.length === 0 ? null : Array.from(text).slice(0, 300).join('');
};

/** Reads the text layer of a PDF. Closed failures are returned; anything unexpected is thrown (the parent treats a throw as a retryable crash). */
export async function extractPdfText(bytes: Uint8Array, limits: { maxPages?: number; maxTextChars?: number } = {}): Promise<PdfResult> {
  const maxPages = limits.maxPages ?? PDF_MAX_PAGES;
  const maxTextChars = limits.maxTextChars ?? PDF_MAX_TEXT_CHARS;
  if (!scanPdfStreams(bytes)) return { ok: false, reason: 'too-complex' };
  // pdfjs reports through `console.log` (stdout is this process's protocol channel) and warns that it has no canvas (it is not needed to read text): both are silenced while it loads and runs.
  const saved = { log: console.log, warn: console.warn, error: console.error, info: console.info };
  const quiet = (): void => undefined;
  console.log = quiet; console.warn = quiet; console.error = quiet; console.info = quiet;
  try {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    (globalThis as Record<string, unknown>)['pdfjsWorker'] ??= await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
    const task = pdfjs.getDocument({
      data: new Uint8Array(bytes), disableFontFace: true, useSystemFonts: false, useWorkerFetch: false, enableXfa: false,
      disableAutoFetch: true, disableStream: true, disableRange: true, verbosity: 0,
    });
    let doc;
    try {
      doc = await task.promise;
    } catch (error) {
      if ((error as { name?: unknown } | null)?.name === 'PasswordException') return { ok: false, reason: 'encrypted' };
      return { ok: false, reason: 'malformed' };
    }
    try {
      const pageCount = doc.numPages;
      if (!Number.isInteger(pageCount) || pageCount < 1) return { ok: false, reason: 'malformed' };
      if (pageCount > maxPages) return { ok: false, reason: 'too-many-pages' };
      const pages: string[] = [];
      const pageFlags: PdfPageFlag[] = [];
      let chars = 0;
      let truncated = false;
      for (let number = 1; number <= pageCount; number += 1) {
        if (truncated) { pages.push(''); pageFlags.push('not-read'); continue; }
        let text: string;
        try {
          const page = await doc.getPage(number);
          const content = await page.getTextContent();
          text = pageText(content.items as TextItem[]);
          page.cleanup();
        } catch {
          pages.push(''); pageFlags.push('unreadable');
          continue;
        }
        if (nonSpace(text) < PDF_MIN_PAGE_CHARS) { pages.push(''); pageFlags.push('awaiting-text-recognition'); continue; }
        if (chars + text.length > maxTextChars) { text = text.slice(0, Math.max(0, maxTextChars - chars)); truncated = true; }
        chars += text.length;
        pages.push(text);
        pageFlags.push('text');
      }
      let title: string | null = null;
      let created: string | null = null;
      let modified: string | null = null;
      try {
        const meta = await doc.getMetadata();
        const info = (meta.info ?? {}) as Record<string, unknown>;
        title = cleanTitle(info['Title']);
        created = pdfDateToIso(info['CreationDate']);
        modified = pdfDateToIso(info['ModDate']);
      } catch { /* a damaged Info dictionary only loses the metadata */ }
      return { ok: true, pageCount, pageFlags, pages, title, created, modified, truncated };
    } finally {
      await task.destroy().catch(() => undefined);
    }
  } finally {
    console.log = saved.log; console.warn = saved.warn; console.error = saved.error; console.info = saved.info;
  }
}
