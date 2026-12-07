import { htmlToMarkdown } from './html-to-markdown.js';
import { precheckHtml } from './precheck.js';
import type { PrecheckRefusal } from './precheck.js';

/**
 * The extraction itself (32-SS3, Milestone 896 part B, PD-190): pre-scan, a `linkedom` DOM, Readability on its live element, then the allowlist converter. It runs ONLY inside the child process
 * (`readable-worker.ts`) with a 256 MB heap ceiling and the parent's wall-clock kill; the Hub process never imports `linkedom` or Readability (both are loaded here, lazily, so the code and
 * its 0.9 MB of bundle cost nothing until the first extraction).
 *
 * Readability runs with `serializer: el => el`, which hands back the live element instead of serialising it to HTML (so no HTML string is ever produced). The element count (`maxElemsToParse`) is the
 * second line behind the pre-scan and is checked here, because Readability's own check is a no-op on `linkedom`. The result is text only: a Markdown body (`htmlToMarkdown` is the sanitizer) and four plain strings, each clipped.
 */
export const MAX_ELEMS_TO_PARSE = 120_000;
/** A page whose readable text is shorter than this is not an article (a login wall, a consent page, a redirect stub). */
export const MIN_ARTICLE_CHARS = 120;
const FIELD_MAX = { title: 300, byline: 200, excerpt: 600, siteName: 200, lang: 35 } as const;

export interface ReadableArticle {
  title: string | null;
  byline: string | null;
  excerpt: string | null;
  siteName: string | null;
  lang: string | null;
  /** The article as Markdown (text and Markdown syntax only). */
  markdown: string;
}

export type ReadableExtraction =
  | { ok: true; article: ReadableArticle }
  | { ok: false; reason: 'too-complex'; detail: PrecheckRefusal | 'elements' | 'parse' }
  | { ok: false; reason: 'no-article' };

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

function clean(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
  if (text.length === 0) return null;
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

interface ReadabilityArticle {
  title?: unknown;
  byline?: unknown;
  excerpt?: unknown;
  siteName?: unknown;
  lang?: unknown;
  content?: unknown;
}

export async function extractReadable(html: string, options: { url: string; maxElemsToParse?: number }): Promise<ReadableExtraction> {
  const scan = precheckHtml(html);
  if (!scan.ok) return { ok: false, reason: 'too-complex', detail: scan.reason };
  const [{ parseHTML }, { Readability }] = await Promise.all([import('linkedom'), import('@mozilla/readability')]);
  const { document } = parseHTML(html);
  // Readability's own `maxElemsToParse` counts `getElementsByTagName('*')`, which `linkedom` answers with an empty list (so the option is a no-op there): the second line is counted here.
  const limit = options.maxElemsToParse ?? MAX_ELEMS_TO_PARSE;
  if (document.querySelectorAll('*').length > limit) return { ok: false, reason: 'too-complex', detail: 'elements' };
  let article: ReadabilityArticle | null;
  try {
    const reader = new Readability(document as unknown as Document, {
      maxElemsToParse: limit,
      keepClasses: false,
      disableJSONLD: false,
      serializer: ((el: Node) => el) as unknown as (node: Node) => string,
    });
    article = reader.parse() as ReadabilityArticle | null;
  } catch {
    // Readability aborts with an Error when the document has more elements than `maxElemsToParse`; anything else it throws is a document it cannot handle.
    return { ok: false, reason: 'too-complex', detail: 'elements' };
  }
  if (article === null || typeof article.content !== 'object' || article.content === null) return { ok: false, reason: 'no-article' };
  const markdown = htmlToMarkdown(article.content as Node, { baseUrl: options.url });
  if (markdown.replace(/[\s\*_`#>|\-[\]()]/g, '').length < MIN_ARTICLE_CHARS) return { ok: false, reason: 'no-article' };
  return {
    ok: true,
    article: {
      title: clean(article.title, FIELD_MAX.title),
      byline: clean(article.byline, FIELD_MAX.byline),
      excerpt: clean(article.excerpt, FIELD_MAX.excerpt),
      siteName: clean(article.siteName, FIELD_MAX.siteName),
      lang: clean(article.lang, FIELD_MAX.lang),
      markdown,
    },
  };
}
