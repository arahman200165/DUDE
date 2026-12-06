/**
 * Portable (no Node dependency; moved here from the Device Agent at Milestone 869 so the Hub, web and Android search share it).
 * Turns arbitrary user input into a safe FTS5 MATCH expression for the `unicode61` passage index (PD-168), or null when
 * the input has nothing searchable. Every term is quoted, so FTS5 operators (`AND`, `OR`, `NOT`, `NEAR`), column filters
 * (`title:`), `^`, `-`, `+`, parentheses and `*` in the input are plain text, never syntax. A balanced `"quoted run"`
 * becomes a phrase; an unbalanced quote is ignored. Terms are implicitly ANDed. With `prefixLast` (the default) the final
 * bare term is a prefix match, unless the input ends in whitespace.
 */
export function toFtsQuery(input: string, options: { prefixLast?: boolean } = {}): string | null {
  const prefixLast = options.prefixLast !== false;
  const parts: Array<{ words: string[]; phrase: boolean }> = [];
  const pieces = input.split('"');
  const balanced = pieces.length % 2 === 1;
  pieces.forEach((piece, index) => {
    const words = piece.match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
    if (words.length === 0) return;
    const quoted = balanced && index % 2 === 1;
    if (quoted) parts.push({ words, phrase: true });
    else for (const word of words) parts.push({ words: [word], phrase: false });
  });
  if (parts.length === 0) return null;
  const last = parts[parts.length - 1];
  const prefix = prefixLast && !last.phrase && !/\s$/.test(input) && !input.endsWith('"');
  return parts.map((p, i) => `"${p.words.join(' ')}"${prefix && i === parts.length - 1 ? '*' : ''}`).join(' ');
}

/** The markers an FTS5 `snippet()` or `highlight()` call wraps a match in (control characters that do not occur in prose), see `parseHighlighted`. */
export const HIGHLIGHT_OPEN = '\u0002';
export const HIGHLIGHT_CLOSE = '\u0003';

/** A matched run inside a highlighted text, in UTF-16 code units of `text` (`end` exclusive): what `String.prototype.slice` takes. */
export interface HighlightRange {
  start: number;
  end: number;
}

export interface Highlighted {
  text: string;
  ranges: HighlightRange[];
}

/**
 * Turns the output of `snippet(table, col, HIGHLIGHT_OPEN, HIGHLIGHT_CLOSE, ...)` into plain text plus structured ranges, so no client ever receives
 * markup built from user text (a UI renders `text` and wraps the ranges itself, which is safe by construction). The marker characters are removed; an
 * unbalanced or nested marker (the source text itself contained one) is tolerated: a stray close is dropped, an unclosed open runs to the end, and an
 * empty range is omitted. Ranges are ordered, non-overlapping and inside `text`.
 */
export function parseHighlighted(marked: string): Highlighted {
  let text = '';
  const ranges: HighlightRange[] = [];
  let open = -1;
  for (const char of marked) {
    if (char === HIGHLIGHT_OPEN) {
      if (open < 0) open = text.length;
    } else if (char === HIGHLIGHT_CLOSE) {
      if (open >= 0 && text.length > open) ranges.push({ start: open, end: text.length });
      open = -1;
    } else {
      text += char;
    }
  }
  if (open >= 0 && text.length > open) ranges.push({ start: open, end: text.length });
  return { text, ranges };
}
