import { safeExternalUrl } from './savesphere-bookmark';

/**
 * A small, text-only reader for the Hub's readable-text snapshot (32-SS3, Milestone 899, PD-190). The Hub already reduced the page to Markdown with an allowlist converter (text and Markdown
 * syntax only, links http, https and mailto), but the page does not trust that: this turns the Markdown into plain blocks and runs that the template draws as TEXT NODES (Angular interpolation),
 * so no HTML, no `innerHTML`, no script and no remote image can come out of it, whatever the text says. Links keep their target only when it is a safe http, https or mailto URL; an image is
 * shown as `[image: alt]` text (nothing is fetched from the page's server). Anything it does not understand is plain text.
 */

export interface InlineRun {
  readonly text: string;
  readonly strong: boolean;
  readonly em: boolean;
  readonly code: boolean;
  /** A safe link target, or null for plain text. */
  readonly href: string | null;
}

export type SnapshotBlock =
  | { readonly kind: 'heading'; readonly level: 1 | 2 | 3 | 4 | 5 | 6; readonly runs: readonly InlineRun[] }
  | { readonly kind: 'paragraph'; readonly runs: readonly InlineRun[] }
  | { readonly kind: 'quote'; readonly runs: readonly InlineRun[] }
  | { readonly kind: 'list'; readonly ordered: boolean; readonly items: readonly { readonly depth: number; readonly runs: readonly InlineRun[] }[] }
  | { readonly kind: 'pre'; readonly text: string }
  | { readonly kind: 'rule' };

interface Style { readonly strong: boolean; readonly em: boolean; readonly code: boolean; readonly href: string | null }
const PLAIN: Style = { strong: false, em: false, code: false, href: null };
const MAX_NEST = 6;

/** A link target that is safe to put in an `href`: http, https or mailto only. */
export function safeLinkTarget(raw: string): string | null {
  const trimmed = raw.trim().replace(/\s+"[^"]*"$/, '').replace(/^<|>$/g, '');
  if (/^mailto:[^\s<>"]{1,300}$/i.test(trimmed)) return trimmed;
  return safeExternalUrl(trimmed);
}

const isWordChar = (ch: string | undefined): boolean => ch !== undefined && /[\p{L}\p{N}]/u.test(ch);

/** Finds the `)` closing a link target that starts after `(` at `from`, allowing one level of balanced parentheses (Wikipedia-style URLs). */
function closingParen(text: string, from: number): number {
  let depth = 1;
  for (let i = from; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') { i++; continue; }
    if (ch === '(') depth++;
    else if (ch === ')' && --depth === 0) return i;
    if (ch === '\n') return -1;
  }
  return -1;
}

function parseInline(text: string, style: Style, depth: number, out: InlineRun[]): void {
  let buffer = '';
  const flush = (): void => {
    if (buffer !== '') out.push({ text: buffer, ...style });
    buffer = '';
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (ch === '\\' && i + 1 < text.length && /[\\`*_{}[\]()#+\-.!|>~<]/.test(text[i + 1] as string)) {
      buffer += text[++i];
      continue;
    }
    if (ch === '`') {
      const end = text.indexOf('`', i + 1);
      if (end > i) {
        flush();
        out.push({ text: text.slice(i + 1, end), ...style, code: true });
        i = end;
        continue;
      }
    }
    if (depth < MAX_NEST && (ch === '[' || (ch === '!' && text[i + 1] === '['))) {
      const image = ch === '!';
      const open = image ? i + 1 : i;
      const close = text.indexOf('](', open + 1);
      const end = close === -1 ? -1 : closingParen(text, close + 2);
      if (close > open && end > close) {
        const label = text.slice(open + 1, close);
        flush();
        if (image) {
          out.push({ text: `[image: ${label.trim() === '' ? 'no description' : label.replace(/[\n\r]/g, ' ')}]`, ...style });
        } else {
          const href = safeLinkTarget(text.slice(close + 2, end));
          parseInline(label, href === null ? style : { ...style, href }, depth + 1, out);
        }
        i = end;
        continue;
      }
    }
    if (depth < MAX_NEST && (ch === '*' || ch === '_')) {
      const strong = text[i + 1] === ch;
      const marker = strong ? ch + ch : ch;
      const intraword = ch === '_' && isWordChar(text[i - 1]);
      const after = text[i + marker.length];
      if (!intraword && after !== undefined && !/\s/.test(after)) {
        let end = text.indexOf(marker, i + marker.length);
        // A closing `_` inside a word (snake_case) is not an emphasis end.
        while (end !== -1 && ch === '_' && isWordChar(text[end + marker.length])) end = text.indexOf(marker, end + marker.length);
        if (end > i + marker.length && !/\s/.test(text[end - 1] as string)) {
          flush();
          parseInline(text.slice(i + marker.length, end), strong ? { ...style, strong: true } : { ...style, em: true }, depth + 1, out);
          i = end + marker.length - 1;
          continue;
        }
      }
    }
    buffer += ch;
  }
  flush();
}

export function parseInlineRuns(text: string): readonly InlineRun[] {
  const out: InlineRun[] = [];
  parseInline(text, PLAIN, 0, out);
  return out;
}

const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const BULLET = /^(\s*)([-*+])\s+(.*)$/;
const ORDERED = /^(\s*)(\d{1,9})[.)]\s+(.*)$/;
const FENCE = /^\s{0,3}(```|~~~)/;

/** Reads at most `maxChars` of Markdown into blocks (the caller says how much to draw). */
export function parseSnapshotMarkdown(markdown: string, maxChars = Number.POSITIVE_INFINITY): readonly SnapshotBlock[] {
  const lines = (markdown.length > maxChars ? markdown.slice(0, maxChars) : markdown).replace(/\r\n?/g, '\n').split('\n');
  const blocks: SnapshotBlock[] = [];
  let paragraph: string[] = [];
  const endParagraph = (): void => {
    if (paragraph.length > 0) blocks.push({ kind: 'paragraph', runs: parseInlineRuns(paragraph.join(' ')) });
    paragraph = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    const fence = FENCE.exec(line);
    if (fence !== null) {
      endParagraph();
      const code: string[] = [];
      for (i++; i < lines.length && !(lines[i] as string).trimStart().startsWith(fence[1] as string); i++) code.push(lines[i] as string);
      blocks.push({ kind: 'pre', text: code.join('\n') });
      continue;
    }
    if (line.trim() === '') { endParagraph(); continue; }
    const heading = HEADING.exec(line);
    if (heading !== null) {
      endParagraph();
      blocks.push({ kind: 'heading', level: (heading[1] as string).length as 1 | 2 | 3 | 4 | 5 | 6, runs: parseInlineRuns(heading[2] as string) });
      continue;
    }
    if (RULE.test(line)) { endParagraph(); blocks.push({ kind: 'rule' }); continue; }
    if (line.trimStart().startsWith('>')) {
      endParagraph();
      const quote: string[] = [];
      for (; i < lines.length && (lines[i] as string).trimStart().startsWith('>'); i++) quote.push((lines[i] as string).trimStart().replace(/^>\s?/, ''));
      i--;
      blocks.push({ kind: 'quote', runs: parseInlineRuns(quote.join(' ')) });
      continue;
    }
    if (line.trimStart().startsWith('|')) {
      endParagraph();
      const table: string[] = [];
      for (; i < lines.length && (lines[i] as string).trimStart().startsWith('|'); i++) table.push(lines[i] as string);
      i--;
      blocks.push({ kind: 'pre', text: table.join('\n') });
      continue;
    }
    const item = BULLET.exec(line) ?? ORDERED.exec(line);
    if (item !== null) {
      endParagraph();
      const ordered = ORDERED.test(line) && !BULLET.test(line);
      const items: { depth: number; runs: readonly InlineRun[] }[] = [];
      for (; i < lines.length; i++) {
        const current = lines[i] as string;
        const match = (ordered ? ORDERED : BULLET).exec(current);
        if (match === null) {
          // A wrapped line of the previous item.
          if (current.trim() !== '' && /^\s{2,}\S/.test(current) && items.length > 0) {
            const last = items[items.length - 1] as { depth: number; runs: readonly InlineRun[] };
            items[items.length - 1] = { depth: last.depth, runs: [...last.runs, ...parseInlineRuns(` ${current.trim()}`)] };
            continue;
          }
          break;
        }
        items.push({ depth: Math.min(Math.floor((match[1] as string).length / 2), 4), runs: parseInlineRuns(match[3] as string) });
      }
      i--;
      blocks.push({ kind: 'list', ordered, items });
      continue;
    }
    paragraph.push(line.trim());
  }
  endParagraph();
  return blocks;
}
