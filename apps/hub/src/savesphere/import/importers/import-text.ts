import { createHash } from 'node:crypto';
import { TITLE_MAX_LENGTH, normalizeUrl } from '@dude-devtools/savesphere';

/**
 * Helpers the three Milestone 914 importers share (Evernote ENEX, Netscape bookmarks, folders and Markdown). Pure functions over untrusted text and bytes: nothing here reads a file, the network or the
 * database. They run only inside the parse worker, called by an importer plugin.
 */

export const sha256Hex = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');

/** The link an imported attachment is shown with in a note body (PD-182): the Hub's blob route, the same shape the mail pipeline builds. */
export const importBlobHref = (sha256: string): string => `/api/v1/savesphere/blobs/${sha256}`;

const CONTROL = /[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]+/g;

/** A title the way the framework will store it (control and bidi characters become spaces, runs of space collapse, at most `TITLE_MAX_LENGTH` characters, never empty). Wikilinks resolve by this text. */
export function cleanTitle(raw: string): string {
  const text = raw.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
  if (text.length === 0) return 'Untitled';
  const chars = Array.from(text);
  return chars.length <= TITLE_MAX_LENGTH ? text : chars.slice(0, TITLE_MAX_LENGTH).join('').trimEnd();
}

/** A file name safe to keep as an attachment name: the last path segment, no control characters, at most 200 characters. */
export function safeFileName(raw: string, fallback: string): string {
  const last = raw.replace(/\\/g, '/').split('/').pop() ?? '';
  const text = last.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
  const clipped = Array.from(text).slice(0, 200).join('').trim();
  return clipped.length === 0 || /^\.+$/.test(clipped) ? fallback : clipped;
}

/** An ISO instant from epoch seconds (a Netscape `ADD_DATE`), or null. */
export function isoFromEpochSeconds(value: string | undefined): string | null {
  if (value === undefined || !/^\d{1,13}$/.test(value)) return null;
  let n = Number(value);
  // Some exporters write milliseconds, some microseconds.
  if (n > 1e14) n /= 1e6;
  else if (n > 1e11) n /= 1e3;
  const date = new Date(n * 1000);
  return Number.isFinite(date.getTime()) && date.getUTCFullYear() >= 1990 && date.getUTCFullYear() <= 2100 ? date.toISOString() : null;
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** Decodes the few HTML entities that matter in a bookmark title (named: amp, lt, gt, quot, apos, nbsp; numeric). Anything else stays as written. */
export function decodeBasicEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z]{2,6});/g, (whole, name: string) => {
    if (name[0] === '#') {
      const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[name.toLowerCase()] ?? whole;
  });
}

const startsWith = (bytes: Uint8Array, signature: readonly number[], at = 0): boolean => signature.every((byte, index) => bytes[at + index] === byte);
const ascii = (bytes: Uint8Array, at: number, text: string): boolean => bytes.length >= at + text.length && [...text].every((ch, index) => bytes[at + index] === ch.charCodeAt(0));

/** The media type of a byte sequence by its leading bytes, or null when it is none of the known binary formats. Text formats (HTML, SVG, scripts) are never detected: they stay unknown. */
export function sniffMediaType(bytes: Uint8Array): string | null {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (ascii(bytes, 0, 'GIF87a') || ascii(bytes, 0, 'GIF89a')) return 'image/gif';
  if (ascii(bytes, 0, 'RIFF') && ascii(bytes, 8, 'WEBP')) return 'image/webp';
  if (ascii(bytes, 0, 'RIFF') && ascii(bytes, 8, 'WAVE')) return 'audio/wav';
  if (ascii(bytes, 0, 'BM') && bytes.length > 14) return 'image/bmp';
  if (startsWith(bytes, [0x49, 0x49, 0x2a, 0x00]) || startsWith(bytes, [0x4d, 0x4d, 0x00, 0x2a])) return 'image/tiff';
  if (startsWith(bytes, [0x00, 0x00, 0x01, 0x00]) && bytes.length > 6) return 'image/x-icon';
  if (ascii(bytes, 0, '%PDF-')) return 'application/pdf';
  if (startsWith(bytes, [0x50, 0x4b, 0x03, 0x04])) return 'application/zip';
  if (startsWith(bytes, [0x1f, 0x8b])) return 'application/gzip';
  if (startsWith(bytes, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])) return 'application/x-7z-compressed';
  if (ascii(bytes, 0, 'Rar!')) return 'application/vnd.rar';
  if (ascii(bytes, 0, 'OggS')) return 'audio/ogg';
  if (ascii(bytes, 0, 'fLaC')) return 'audio/flac';
  if (ascii(bytes, 0, 'ID3') || (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0)) return 'audio/mpeg';
  if (ascii(bytes, 4, 'ftyp')) return ascii(bytes, 8, 'M4A') ? 'audio/mp4' : ascii(bytes, 8, 'heic') || ascii(bytes, 8, 'heix') ? 'image/heic' : 'video/mp4';
  if (startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3])) return 'video/webm';
  if (startsWith(bytes, [0xd0, 0xcf, 0x11, 0xe0])) return 'application/x-ole-storage';
  if (ascii(bytes, 0, '{\\rtf')) return 'application/rtf';
  return null;
}

/** Declared types an importer never trusts for a stored attachment: they are active content when served. */
const ACTIVE_TYPES = /^(text\/html|application\/xhtml\+xml|image\/svg\+xml|text\/javascript|application\/javascript|text\/xml|application\/xml)$/i;
const TYPE_SHAPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,60}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,100}$/i;

/**
 * The media type to store for an attachment: the magic bytes win; else the declared type when it is well-formed and not active content; else `application/octet-stream`. A declared image type the bytes do
 * not confirm is downgraded, so a file that only claims to be a picture is never shown as one.
 */
export function attachmentMediaType(bytes: Uint8Array, declared: string | null | undefined): string {
  const sniffed = sniffMediaType(bytes);
  if (sniffed !== null) return sniffed;
  const type = (declared ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (type.length === 0 || !TYPE_SHAPE.test(type) || ACTIVE_TYPES.test(type) || type.startsWith('image/') || type.startsWith('video/') || type.startsWith('audio/')) return 'application/octet-stream';
  return type;
}

/** A file extension for a media type, or `''`. */
export function extensionOf(mediaType: string): string {
  const table: Record<string, string> = {
    'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'image/bmp': '.bmp', 'image/tiff': '.tiff', 'application/pdf': '.pdf', 'application/zip': '.zip',
    'audio/mpeg': '.mp3', 'audio/wav': '.wav', 'audio/ogg': '.ogg', 'video/mp4': '.mp4', 'text/plain': '.txt',
  };
  return table[mediaType] ?? '';
}

// ---- Markdown from plain text (Milestone 915: mail and chat importers) ---------------------------------------------------------------------------------------

/**
 * Text as Markdown that renders as that exact text: Markdown punctuation and `<`, `&` are escaped, a line that would start a heading, list, rule, setext underline or ordered list loses its marker, leading
 * space (an indented code block) is dropped, and blank lines separate paragraphs. Line breaks inside a paragraph become hard breaks (a trailing backslash). It is how an importer puts a message that was
 * never Markdown (a mail's text part, a chat line) into a Markdown body without any of it being read as syntax.
 */
export function escapeInlineMarkdown(text: string): string {
  return text.replace(/([\\`*_[\]<>&~|])/g, '\\$1');
}

/** Keeps already-escaped text from starting a block (a heading, a list, a rule, a setext underline, an ordered list) when it begins a line. */
export function escapeLeadingMarker(escaped: string): string {
  return escaped.replace(/^(?:[#+=-]|(\d{1,9})(?=[.)]))/, (match, digits: string | undefined) => (digits === undefined ? `\\${match}` : `${digits}\\`));
}

/** Escapes one line of plain text for the start of a Markdown block (see `plainTextToMarkdown`). */
export function escapeMarkdownLine(line: string): string {
  return escapeLeadingMarker(escapeInlineMarkdown(line.replace(/^[\s\u00a0]+/, '').trimEnd()));
}

export function plainTextToMarkdown(text: string): string {
  const normalized = text.replace(/\r\n?/g, '\n');
  const paragraphs: string[] = [];
  for (const paragraph of normalized.split(/\n[ \t]*\n/)) {
    const lines = paragraph.replace(/^\n+|\n+$/g, '').split('\n').filter((line) => line.trim().length > 0).map(escapeMarkdownLine);
    if (lines.length > 0) paragraphs.push(lines.join('\\\n'));
  }
  return paragraphs.join('\n\n');
}

// ---- Links inside chat text (Milestone 915 WhatsApp, Milestone 916 Instagram) ---------------------------------------------------------------------------------

const URL_PATTERN = /https?:\/\/[^\s<>"\u200e]+/gi;
const TRAILING = /[.,;:!?'")\]}>]$/;

/** The address inside a matched URL candidate (trailing punctuation and an unbalanced `)` are not part of it) and what was cut off. */
export function trimUrl(candidate: string): { url: string; tail: string } {
  let url = candidate;
  let tail = '';
  while (TRAILING.test(url)) {
    const last = url.slice(-1);
    if (last === ')' && (url.match(/\(/g)?.length ?? 0) >= (url.match(/\)/g)?.length ?? 0)) break;
    tail = last + tail;
    url = url.slice(0, -1);
  }
  return { url, tail };
}

/** One line of chat text as Markdown: escaped text, a Markdown link for every http(s) address (reported to `found`). Nothing in the text can become syntax. */
export function renderTextWithLinks(text: string, found: (url: string) => void): string {
  let out = '';
  let last = 0;
  for (const match of text.matchAll(URL_PATTERN)) {
    const at = match.index ?? 0;
    const { url, tail } = trimUrl(match[0]);
    if (normalizeUrl(url) === null) continue;
    out += escapeInlineMarkdown(text.slice(last, at));
    out += `[${escapeInlineMarkdown(url)}](${url.replace(/\(/g, '%28').replace(/\)/g, '%29')})${escapeInlineMarkdown(tail)}`;
    found(url);
    last = at + match[0].length;
  }
  return out + escapeInlineMarkdown(text.slice(last));
}
