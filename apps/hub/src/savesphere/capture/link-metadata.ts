/**
 * The link metadata parser (32-SS3, Milestone 896, PD-190): a SMALL, tolerant reader of the `<head>` of a fetched page. It is not a DOM and not an HTML parser: the readable-text job
 * (Milestone 896 part B) is the one that builds a `linkedom` document, in a child process. This one only ever scans the first 256 KiB, stops at `</head>` or the first `<body>`, skips
 * comments and the raw-text elements (`script`, `style`, `template`, `noscript`), reads attributes with quote awareness and never executes or follows anything. Its output is plain
 * text and absolute http(s) URLs, all length-capped; a hostile page can only make it return less.
 *
 * It reads: the title (`og:title`, `twitter:title`, then `<title>`), the description (`og:description`, `twitter:description`, then `description`), the site name (`og:site_name`,
 * `application-name`), the canonical URL (`<link rel=canonical>`, then `og:url`), icon candidates (`<link rel=icon|shortcut icon|apple-touch-icon>`, best first, with `/favicon.ico` as the
 * last resort) and preview image candidates (`og:image`, `twitter:image`).
 */
export const HEAD_SCAN_MAX_BYTES = 256 * 1024;
const URL_MAX_LENGTH = 2048;
const TEXT_MAX_LENGTH = { title: 300, description: 2000, siteName: 200 } as const;
export const ICON_CANDIDATES_MAX = 4;
export const IMAGE_CANDIDATES_MAX = 3;

export interface LinkMetadata {
  title: string | null;
  description: string | null;
  siteName: string | null;
  canonicalUrl: string | null;
  iconCandidates: string[];
  imageCandidates: string[];
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', copy: '©', reg: '®', trade: '™', middot: '·', bull: '•' };

/** Decodes the character references that appear in titles and attribute values; an unknown one stays as written. */
export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z][a-z0-9]{1,8});/gi, (whole, body: string) => {
    if (body.startsWith('#')) {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code < 1 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '';
      return String.fromCodePoint(code);
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
  });
}

/** Collapses whitespace, drops control characters and bidi controls, and clips. `null` when nothing is left. */
export function cleanText(text: string | undefined, max: number): string | null {
  if (text === undefined) return null;
  // eslint-disable-next-line no-control-regex
  const cleaned = decodeEntities(text).replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g, ' ').replace(/\s+/g, ' ').trim();
  if (cleaned.length === 0) return null;
  return cleaned.length > max ? `${cleaned.slice(0, max - 1).trimEnd()}…` : cleaned;
}

/** An absolute http(s) URL from `value` resolved against `base`, or `null`. Credentials and over-long values are refused. */
export function absoluteHttpUrl(value: string | undefined, base: string): string | null {
  if (value === undefined) return null;
  // eslint-disable-next-line no-control-regex
  const text = decodeEntities(value).replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (text.length === 0 || text.length > URL_MAX_LENGTH) return null;
  try {
    const url = new URL(text, base);
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username !== '' || url.password !== '') return null;
    url.hash = '';
    const href = url.href;
    return href.length > URL_MAX_LENGTH ? null : href;
  } catch {
    return null;
  }
}

interface Tag { name: string; attrs: Map<string, string>; end: number; selfClose: boolean }

/** Reads one tag starting at `start` (a `<`): its name, quote-aware attributes and the index after `>`; `null` when there is none. */
function readTag(html: string, start: number): Tag | null {
  const nameMatch = /^<\/?([a-zA-Z][^\s/>]*)/.exec(html.slice(start, start + 64));
  if (nameMatch === null) return null;
  const name = (nameMatch[1] as string).toLowerCase();
  let i = start + nameMatch[0].length;
  const attrs = new Map<string, string>();
  const length = html.length;
  while (i < length) {
    while (i < length && /[\s/]/.test(html[i] as string)) i++;
    if (i >= length) return null;
    if (html[i] === '>') return { name, attrs, end: i + 1, selfClose: false };
    const nameStart = i;
    while (i < length && !/[\s/>=]/.test(html[i] as string)) i++;
    const attrName = html.slice(nameStart, i).toLowerCase();
    while (i < length && /\s/.test(html[i] as string)) i++;
    let value = '';
    if (html[i] === '=') {
      i++;
      while (i < length && /\s/.test(html[i] as string)) i++;
      const quote = html[i];
      if (quote === '"' || quote === "'") {
        const close = html.indexOf(quote, i + 1);
        if (close === -1) return null;
        value = html.slice(i + 1, close);
        i = close + 1;
      } else {
        const valueStart = i;
        while (i < length && !/[\s>]/.test(html[i] as string)) i++;
        value = html.slice(valueStart, i);
      }
    }
    if (attrName.length > 0 && !attrs.has(attrName) && attrs.size < 64) attrs.set(attrName, value);
  }
  return null;
}

/** The index of the next `</name` at or after `from`, compared without regard to case (never through `toLowerCase`, which can change a string's length). */
function indexOfClose(text: string, name: string, from: number): number {
  const pattern = new RegExp(`</${name}`, 'gi');
  pattern.lastIndex = from;
  return pattern.exec(text)?.index ?? -1;
}

const RAW_TEXT = new Set(['script', 'style', 'template', 'noscript']);

/** Parses the head of `html` (already decoded) for the page at `baseUrl`. */
export function parseLinkMetadata(html: string, baseUrl: string): LinkMetadata {
  const text = html.length > HEAD_SCAN_MAX_BYTES ? html.slice(0, HEAD_SCAN_MAX_BYTES) : html;
  const meta = new Map<string, string>();
  let titleTag: string | undefined;
  let canonical: string | undefined;
  const icons: Array<{ href: string; rank: number }> = [];
  const imageTags: Array<{ value: string; rank: number }> = [];
  let i = 0;
  while (i < text.length) {
    const lt = text.indexOf('<', i);
    if (lt === -1) break;
    if (text.startsWith('<!--', lt)) {
      const close = text.indexOf('-->', lt + 4);
      if (close === -1) break;
      i = close + 3;
      continue;
    }
    const closing = text[lt + 1] === '/';
    const tag = readTag(text, lt);
    if (tag === null) { i = lt + 1; continue; }
    i = tag.end;
    if (closing) {
      if (tag.name === 'head') break;
      continue;
    }
    if (tag.name === 'body') break;
    if (RAW_TEXT.has(tag.name)) {
      const close = indexOfClose(text, tag.name, i);
      if (close === -1) break;
      i = close;
      continue;
    }
    if (tag.name === 'title' && titleTag === undefined) {
      const close = indexOfClose(text, 'title', i);
      titleTag = text.slice(i, close === -1 ? Math.min(text.length, i + 2000) : close);
      continue;
    }
    if (tag.name === 'meta') {
      const key = (tag.attrs.get('property') ?? tag.attrs.get('name') ?? tag.attrs.get('itemprop') ?? '').toLowerCase().trim();
      const content = tag.attrs.get('content');
      if (key.length > 0 && content !== undefined && !meta.has(key)) meta.set(key, content);
      // Every og:image and twitter:image tag is a candidate, in page order, og first.
      if (content !== undefined && /^(og:image(:url|:secure_url)?|twitter:image(:src)?)$/.test(key)) imageTags.push({ value: content, rank: key.startsWith('og:') ? 0 : 1 });
    } else if (tag.name === 'link') {
      const rels = (tag.attrs.get('rel') ?? '').toLowerCase().split(/\s+/).filter((r) => r.length > 0);
      const href = tag.attrs.get('href');
      if (href === undefined) continue;
      if (rels.includes('canonical') && canonical === undefined) canonical = href;
      else if (rels.includes('icon') || rels.includes('apple-touch-icon') || rels.includes('apple-touch-icon-precomposed')) {
        const apple = rels.some((r) => r.startsWith('apple-touch-icon'));
        const size = largestSize(tag.attrs.get('sizes'));
        // Best first: a 32 to 256 px icon, then larger, then small, then the apple icons (usually big, but opaque and often cropped for a list).
        const rank = (apple ? 100 : 0) + (size === 0 ? 10 : size >= 32 && size <= 256 ? 0 : size > 256 ? 20 : 30);
        icons.push({ href, rank });
      }
    }
  }

  const first = (...keys: string[]): string | undefined => { for (const key of keys) { const value = meta.get(key); if (value !== undefined && value.trim() !== '') return value; } return undefined; };
  const images: string[] = [];
  for (const tag of [...imageTags].sort((x, y) => x.rank - y.rank)) {
    const url = absoluteHttpUrl(tag.value, baseUrl);
    if (url !== null && !images.includes(url)) images.push(url);
  }
  const iconUrls: string[] = [];
  for (const icon of icons.sort((a, b) => a.rank - b.rank)) {
    const url = absoluteHttpUrl(icon.href, baseUrl);
    if (url !== null && !iconUrls.includes(url)) iconUrls.push(url);
  }
  const fallback = absoluteHttpUrl('/favicon.ico', baseUrl);
  if (fallback !== null && !iconUrls.includes(fallback)) iconUrls.push(fallback);
  return {
    title: cleanText(first('og:title', 'twitter:title') ?? titleTag, TEXT_MAX_LENGTH.title),
    description: cleanText(first('og:description', 'twitter:description', 'description'), TEXT_MAX_LENGTH.description),
    siteName: cleanText(first('og:site_name', 'application-name'), TEXT_MAX_LENGTH.siteName),
    canonicalUrl: absoluteHttpUrl(canonical ?? first('og:url'), baseUrl),
    iconCandidates: iconUrls.slice(0, ICON_CANDIDATES_MAX),
    imageCandidates: images.slice(0, IMAGE_CANDIDATES_MAX),
  };
}

/** The largest square size in a `sizes` attribute (`16x16 32x32`), 0 when absent or `any`. */
function largestSize(sizes: string | undefined): number {
  if (sizes === undefined) return 0;
  let best = 0;
  for (const part of sizes.toLowerCase().split(/\s+/)) {
    const match = /^(\d{1,4})x(\d{1,4})$/.exec(part);
    if (match !== null) best = Math.max(best, Math.min(Number(match[1]), Number(match[2])));
  }
  return best;
}

/** Decodes the fetched bytes of a page: the header's charset, else a `<meta charset>` in the first 2 KiB, else UTF-8. Only the first `limit` bytes (default `HEAD_SCAN_MAX_BYTES`) are decoded. */
export function decodeHtml(body: Uint8Array, contentType: string | null, limit: number = HEAD_SCAN_MAX_BYTES): string {
  const slice = body.length > limit ? body.subarray(0, limit) : body;
  let label = /charset\s*=\s*"?([A-Za-z0-9_.:-]+)/i.exec(contentType ?? '')?.[1];
  if (label === undefined) {
    const sniff = Buffer.from(slice.subarray(0, 2048)).toString('latin1');
    label = /<meta[^>]+charset\s*=\s*["']?([A-Za-z0-9_.:-]+)/i.exec(sniff)?.[1];
  }
  try {
    return new TextDecoder(label ?? 'utf-8', { fatal: false }).decode(slice);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(slice);
  }
}

/** True for the content types a page fetch accepts. */
export function isHtmlContentType(contentType: string | null): boolean {
  if (contentType === null) return true; // a server that names no type is sniffed by the parser (and finds nothing in a non-page)
  const type = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  return type === 'text/html' || type === 'application/xhtml+xml';
}

export type ImageKind = 'png' | 'jpeg' | 'gif' | 'webp' | 'ico' | 'avif';

/**
 * The image type of `bytes` by its magic number, or `null`. This (not the server's `Content-Type`) decides what is stored: SVG, which can carry script, and every other format are refused, and
 * a page cannot make the Hub keep a file that is not one of these raster formats.
 */
export function sniffImage(bytes: Uint8Array): ImageKind | null {
  const b = bytes;
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return 'png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61) return 'gif';
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'webp';
  if (b.length >= 6 && b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0 && (b[4] as number) + ((b[5] as number) << 8) > 0) return 'ico';
  if (b.length >= 12 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70 && b[8] === 0x61 && b[9] === 0x76 && b[10] === 0x69 && (b[11] === 0x66 || b[11] === 0x73)) return 'avif';
  return null;
}
