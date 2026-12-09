import { parseRawMail } from '../mail/mail-raw-parse.js';
import { sectionHeading } from '../mail/mail-section.js';
import { htmlToMarkdown } from './html-to-markdown.js';
import { extractReadable } from './readable-extract.js';
import { precheckHtml } from './precheck.js';
import { extractPdfText } from './pdf-extract.js';
import type { PdfPageFlag } from './pdf-extract.js';
import type { TextKind } from './detect-type.js';

/**
 * The extraction itself of the text-extraction processors (32-SS3, Milestone 917, PD-198), the code the document worker runs (`document-worker.ts`). One function per kind of original, all returning
 * the same shape; each refusal is a closed reason, never a message. It runs only in a child process of the worker pool (it loads `pdfjs-dist`, `linkedom` and `postal-mime`, each lazily).
 *
 * - **PDF**: the text layer (`pdf-extract.ts`), one text per page and a flag per page (`awaiting-text-recognition` for a page with no text layer, the pages OCR will read in 32-SS4).
 * - **HTML**: the Readability article through the allowlist converter, else, when the page is not an article (a stub, a fragment, a form), the whole body through the same converter.
 * - **eml**: the message through the pipeline's own parser (`mail-raw-parse.ts`): a header block of sender, recipients, date and subject, then the body as the pipeline reads it.
 * - **Markdown, plain text, code**: the decoded text as written (a UTF-8 BOM, NUL characters and CR removed). Code is not tokenised or formatted.
 */
export const DOCUMENT_TEXT_MAX_CHARS = 2 * 1024 * 1024;

export type DocumentFailure = 'encrypted' | 'malformed' | 'too-many-pages' | 'too-complex';

export interface DocumentExtraction {
  kind: TextKind;
  /** The text, ready for the artifact (Markdown for HTML and mail, as written for the rest). */
  text: string;
  title: string | null;
  created: string | null;
  modified: string | null;
  pageCount: number | null;
  pageFlags: PdfPageFlag[] | null;
  /** Cut at the text ceiling, or the file was longer than the part that was read. */
  truncated: boolean;
  language: string | null;
}

export type DocumentResult = ({ ok: true } & DocumentExtraction) | { ok: false; reason: DocumentFailure };

export interface DocumentInput {
  kind: TextKind;
  bytes: Uint8Array;
  encoding?: 'utf-8' | 'windows-1252';
  language?: string;
  /** The file is longer than `bytes`. */
  fileTruncated?: boolean;
}

const CONTROL = /[\u0000-\u0008\u000b\u000e-\u001f\u007f]/g;

function decode(bytes: Uint8Array, encoding: 'utf-8' | 'windows-1252' | undefined): string {
  return new TextDecoder(encoding ?? 'utf-8').decode(bytes).replace(/^\ufeff/, '');
}

function clipText(text: string): [string, boolean] {
  if (text.length <= DOCUMENT_TEXT_MAX_CHARS) return [text, false];
  const cut = text.slice(0, DOCUMENT_TEXT_MAX_CHARS);
  const boundary = cut.lastIndexOf('\n\n');
  return [(boundary > cut.length / 2 ? cut.slice(0, boundary) : cut).trimEnd(), true];
}

const base = (kind: TextKind, text: string, truncated: boolean, rest: Partial<DocumentExtraction> = {}): DocumentResult => {
  const [clipped, cut] = clipText(text);
  return { ok: true, kind, text: clipped, title: null, created: null, modified: null, pageCount: null, pageFlags: null, language: null, ...rest, truncated: truncated || cut };
};

async function htmlText(html: string): Promise<DocumentResult> {
  if (!precheckHtml(html).ok) return { ok: false, reason: 'too-complex' };
  const article = await extractReadable(html, { url: 'about:blank' });
  if (article.ok) return base('html', article.article.markdown, false, { title: article.article.title });
  if (article.reason === 'too-complex') return { ok: false, reason: 'too-complex' };
  // Not an article: read the whole body, still through the allowlist converter.
  const { parseHTML } = await import('linkedom');
  let { document } = parseHTML(html);
  if (document.querySelectorAll('*').length > 120_000) return { ok: false, reason: 'too-complex' };
  const title = (document.querySelector('title')?.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
  // For a fragment, or markup with no <html>/<body> (a lone <title> then <p>), `linkedom` leaves the body empty: parse it again wrapped like a page, as the mail pipeline does.
  if (((document.body as unknown as Node | null)?.textContent ?? '').trim().length === 0) document = parseHTML(`<!doctype html><html><body>${html}</body></html>`).document;
  const root = document.body as unknown as Node | null;
  return base('html', root === null ? '' : htmlToMarkdown(root), false, { title: title.length === 0 ? null : title });
}

async function emlText(bytes: Uint8Array): Promise<DocumentResult> {
  const parsed = await parseRawMail(bytes);
  if (!parsed.ok) return { ok: false, reason: parsed.reason === 'too-large' ? 'too-complex' : 'malformed' };
  const { mail } = parsed;
  const lines = [sectionHeading(mail, mail.date ?? '1970-01-01T00:00:00.000Z')];
  const people = (label: string, list: readonly { name: string; address: string }[]): void => {
    if (list.length > 0) lines.push(`${label}: ${list.map((a) => (a.name.length > 0 ? `${a.name} <${a.address}>` : a.address)).join(', ')}`);
  };
  people('To', mail.to);
  people('Cc', mail.cc);
  return base('eml', `${lines.join('\n')}\n\n${mail.body.value}`, false, { title: mail.subject.length > 0 ? mail.subject.slice(0, 300) : null, created: mail.date });
}

/** Extracts the text of one original. */
export async function extractDocumentText(input: DocumentInput): Promise<DocumentResult> {
  const fileTruncated = input.fileTruncated === true;
  switch (input.kind) {
    case 'pdf': {
      const pdf = await extractPdfText(input.bytes);
      if (!pdf.ok) return pdf;
      return base('pdf', pdf.pages.filter((page) => page.length > 0).join('\n\n'), pdf.truncated, {
        title: pdf.title, created: pdf.created, modified: pdf.modified, pageCount: pdf.pageCount, pageFlags: pdf.pageFlags,
      });
    }
    case 'html': {
      const result = await htmlText(decode(input.bytes, input.encoding));
      return result.ok && fileTruncated ? { ...result, truncated: true } : result;
    }
    case 'eml': return emlText(input.bytes);
    case 'markdown':
    case 'text':
    case 'code':
      return base(input.kind, decode(input.bytes, input.encoding).replace(/\r\n?/g, '\n').replace(CONTROL, ''), fileTruncated, input.language === undefined ? {} : { language: input.language });
  }
}
