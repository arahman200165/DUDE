import { htmlToMarkdown } from '../processing/html-to-markdown.js';
import type { CidImage } from '../processing/html-to-markdown.js';
import { precheckHtml } from '../processing/precheck.js';
import { MAIL_HTML_MAX_CHARS } from './mail-types.js';
import type { MailBody } from './mail-types.js';

/**
 * A message's body as the pipeline stores it (32-SS3, Milestone 905, PD-192): the HTML part through the ALLOWLIST converter (`processing/html-to-markdown.ts`, the only sanitizer: it emits
 * text and Markdown syntax for a closed list of elements, never HTML), else the text part, else nothing. This file runs in the mail worker (a child process with a heap ceiling), never in
 * the Hub: it builds a `linkedom` DOM, which the Hub process must not hold.
 *
 * - Remote images are never loaded: an `<img src="https://...">` becomes the link `[image: name](https://...)` the converter writes, and a tracking pixel (width or height 1 or less) is dropped.
 * - An inline `cid:` image whose Content-ID is in `cidImages` becomes `[image: name](<link to the stored attachment>)` (PD-182); an unknown `cid:` is dropped.
 * - HTML the pre-scan refuses, over `MAIL_HTML_MAX_CHARS`, or with too many elements is NOT converted: the text part is used instead (`htmlState: 'skipped'`).
 * - The text part is never read as Markdown (`plain`): the service builds it with `plainTextToIR`, so nothing in a plain message can become a link, a heading or a block id.
 */
export const MAIL_HTML_MAX_ELEMENTS = 120_000;

export interface MailBodyInput {
  html: string | null;
  text: string | null;
  /** Inline images by lower-case Content-ID, the ones the service will store. */
  cidImages?: ReadonlyMap<string, CidImage>;
}

export interface MailBodyResult {
  body: MailBody;
  htmlState: 'converted' | 'skipped' | 'none';
}

const hasText = (value: string | null): value is string => value !== null && value.trim().length > 0;

async function convertHtml(html: string, cidImages: ReadonlyMap<string, CidImage> | undefined): Promise<string | null> {
  if (html.length > MAIL_HTML_MAX_CHARS || !precheckHtml(html).ok) return null;
  const { parseHTML } = await import('linkedom');
  // Wrapped like a page: for a bare fragment `linkedom` leaves `document.body` empty and puts the nodes on the document itself.
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  if (document.querySelectorAll('*').length > MAIL_HTML_MAX_ELEMENTS) return null;
  const root = document.body as unknown as Node | null;
  if (root === null) return '';
  return htmlToMarkdown(root, cidImages === undefined ? {} : { cidImages }).trim();
}

export async function mailBodyOf(input: MailBodyInput): Promise<MailBodyResult> {
  let htmlState: MailBodyResult['htmlState'] = 'none';
  if (hasText(input.html)) {
    let markdown: string | null = null;
    try {
      markdown = await convertHtml(input.html, input.cidImages);
    } catch {
      markdown = null; // a document the DOM library cannot parse is a skipped one, not a failed message
    }
    if (markdown === null) {
      htmlState = 'skipped';
    } else {
      htmlState = 'converted';
      if (markdown.length > 0) return { body: { kind: 'markdown', value: markdown }, htmlState };
    }
  }
  if (hasText(input.text)) return { body: { kind: 'plain', value: input.text }, htmlState };
  return { body: { kind: 'empty', value: '' }, htmlState };
}
