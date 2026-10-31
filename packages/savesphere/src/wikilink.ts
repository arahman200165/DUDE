import { LINK_LABEL_MAX_LENGTH, TITLE_MAX_LENGTH } from './limits.js';
import { isBlockId } from './ids.js';

/**
 * The plain-text wikilink syntax used by Markdown export and by the search side (the rich editor stores a `wikilink` node
 * with the target item ID instead, PD-162): `[[Title]]`, `[[Title#^blockId]]`, `[[Title|label]]` and
 * `[[Title#^blockId|label]]`. A backslash escapes `\`, `[`, `]`, `|` and `#` inside a link and escapes `[` outside one.
 * A link sits on one line, has a non-empty title and, when it names a block, a valid block ID; anything else stays text.
 */
export interface WikilinkToken {
  /** Offset of the first `[` in the source text. */
  start: number;
  /** Offset just past the closing `]]`. */
  end: number;
  raw: string;
  title: string;
  blockId?: string;
  label?: string;
}

export interface WikilinkParts {
  title: string;
  blockId?: string;
  label?: string;
}

const ESCAPABLE = '\\[]|#';

function unescape(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\' && i + 1 < text.length && ESCAPABLE.includes(text[i + 1])) { out += text[i + 1]; i++; }
    else out += text[i];
  }
  return out;
}

/** Offset of the first unescaped occurrence of `needle` at or after `from`, or -1. */
function indexOfUnescaped(text: string, needle: string, from = 0): number {
  for (let i = from; i < text.length; i++) {
    if (text[i] === '\\') { i++; continue; }
    if (text.startsWith(needle, i)) return i;
  }
  return -1;
}

function parseInner(inner: string): WikilinkParts | null {
  const bar = indexOfUnescaped(inner, '|');
  const target = bar === -1 ? inner : inner.slice(0, bar);
  const rawLabel = bar === -1 ? undefined : inner.slice(bar + 1);
  const hash = indexOfUnescaped(target, '#^');
  const rawTitle = hash === -1 ? target : target.slice(0, hash);
  const title = unescape(rawTitle).trim();
  if (title.length === 0 || title.length > TITLE_MAX_LENGTH) return null;
  const parts: WikilinkParts = { title };
  if (hash !== -1) {
    const blockId = target.slice(hash + 2);
    if (!isBlockId(blockId)) return null;
    parts.blockId = blockId;
  }
  if (rawLabel !== undefined) {
    const label = unescape(rawLabel).trim();
    if (label.length > LINK_LABEL_MAX_LENGTH) return null;
    if (label.length > 0) parts.label = label;
  }
  return parts;
}

/** Every wikilink in `text`, in order. Text between links, including an escaped `\[[`, is left alone. */
export function parseWikilinks(text: string): WikilinkToken[] {
  const tokens: WikilinkToken[] = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] === '\\') { i += 2; continue; }
    if (text[i] !== '[' || text[i + 1] !== '[') { i++; continue; }
    const close = indexOfUnescaped(text, ']]', i + 2);
    const newline = text.indexOf('\n', i);
    if (close === -1 || (newline !== -1 && newline < close)) { i += 2; continue; }
    const parts = parseInner(text.slice(i + 2, close));
    if (parts === null) { i += 2; continue; }
    tokens.push({ start: i, end: close + 2, raw: text.slice(i, close + 2), ...parts });
    i = close + 2;
  }
  return tokens;
}

function escapeText(text: string, escapeHashCaret: boolean): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\' || ch === '[' || ch === ']' || ch === '|' || (escapeHashCaret && ch === '#' && text[i + 1] === '^')) out += '\\' + ch;
    else out += ch;
  }
  return out;
}

/** The canonical text of a wikilink. `parseWikilinks(formatWikilink(parts))` returns `parts` for any title, block ID and label that pass the limits. */
export function formatWikilink(parts: WikilinkParts): string {
  let out = '[[' + escapeText(parts.title, true);
  if (parts.blockId !== undefined) out += '#^' + parts.blockId;
  if (parts.label !== undefined && parts.label.length > 0) out += '|' + escapeText(parts.label, false);
  return out + ']]';
}
