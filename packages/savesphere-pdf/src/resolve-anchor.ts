import type { Anchor } from './types.js';

/**
 * Finding a markup anchor again (32-SS4, Milestone 976, PD-225, PD-226). The quads are the primary position and need no search; the quote is what survives when the page text is read again
 * by a different pdf.js version, or when the layer is shown over text that moved a little. `resolveAnchor` is a pure function over the page text as a string, so the Hub, tests and every viewer
 * agree.
 *
 * Statuses:
 * - `exact`: the quoted text occurs where its context matches (the text just before and after it) exactly once. Other occurrences of the same words do not matter: the context told them apart.
 * - `relocated`: the quoted text is found, but its context no longer matches (the text around it changed, or an extractor spaced it differently), and it is the only occurrence, or the best-matching
 *   occurrence by the length of the context that still agrees is clear. The `range` is the new place.
 * - `ambiguous`: the text is there more than once and the context does not single out one (identical context, or no context left to compare). `candidates` lists up to 16 of them.
 * - `lost`: the quoted text is no longer on the page.
 *
 * Whitespace is compared collapsed (every run of whitespace, a non-breaking space included, is one space), so a different line-break or spacing of the same words is not a change. Case and
 * letters are compared as they are. An empty prefix means "the quote began the page text" and an empty suffix "it ended it": the context then matches only there, which is what lets text added
 * before or after a quote at a page edge report `relocated`.
 */
export type AnchorStatus = 'exact' | 'relocated' | 'ambiguous' | 'lost';

/** A half-open range of UTF-16 offsets into the page text that was passed in (not the collapsed copy). */
export interface TextRange {
  start: number;
  end: number;
}

export interface AnchorResolution {
  status: AnchorStatus;
  /** The one place found: set for `exact` and `relocated`. */
  range?: TextRange;
  /** For `ambiguous`: the places that tie (at most `MAX_CANDIDATES`). */
  candidates: TextRange[];
  /** How many occurrences of the quote the page text has (at most `MAX_OCCURRENCES`: a text with more reports `ambiguous`). */
  occurrences: number;
}

export const MAX_CANDIDATES = 16;
export const MAX_OCCURRENCES = 1000;

interface Collapsed {
  text: string;
  /** For each character of `text`, the offset of the character it came from. */
  origin: number[];
}

const isSpace = (c: string): boolean => /\s/.test(c);

function collapse(text: string): Collapsed {
  const out: string[] = [];
  const origin: number[] = [];
  let inSpace = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i]!;
    if (isSpace(c)) {
      if (!inSpace) {
        out.push(' ');
        origin.push(i);
        inSpace = true;
      }
    } else {
      out.push(c);
      origin.push(i);
      inSpace = false;
    }
  }
  return { text: out.join(''), origin };
}

const collapsedText = (text: string): string => collapse(text).text;

function commonSuffix(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n += 1;
  return n;
}

function commonPrefix(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n += 1;
  return n;
}

/** Resolves `anchor.quote` against the text of its page. */
export function resolveAnchor(anchor: Pick<Anchor, 'quote'>, pageText: string): AnchorResolution {
  const exact = collapsedText(anchor.quote.exact).trim();
  if (exact.length === 0) return { status: 'lost', candidates: [], occurrences: 0 };
  const prefix = collapsedText(anchor.quote.prefix).trimEnd();
  const suffix = collapsedText(anchor.quote.suffix).trimStart();
  const page = collapse(pageText);

  const starts: number[] = [];
  let from = 0;
  let truncated = false;
  while (from <= page.text.length - exact.length) {
    const at = page.text.indexOf(exact, from);
    if (at < 0) break;
    if (starts.length >= MAX_OCCURRENCES) {
      truncated = true;
      break;
    }
    starts.push(at);
    from = at + 1;
  }
  if (starts.length === 0) return { status: 'lost', candidates: [], occurrences: 0 };

  const rangeOf = (start: number): TextRange => ({ start: page.origin[start]!, end: page.origin[start + exact.length - 1]! + 1 });
  const info = starts.map((start) => {
    const before = page.text.slice(0, start).trimEnd();
    const after = page.text.slice(start + exact.length).trimStart();
    const prefixOk = prefix.length === 0 ? before.length === 0 : before.endsWith(prefix);
    const suffixOk = suffix.length === 0 ? after.length === 0 : after.startsWith(suffix);
    return { start, full: prefixOk && suffixOk, score: commonSuffix(before, prefix) + commonPrefix(after, suffix) };
  });
  const result = (status: AnchorStatus, picked: typeof info): AnchorResolution => ({
    status,
    ...(status === 'exact' || status === 'relocated' ? { range: rangeOf(picked[0]!.start) } : {}),
    candidates: status === 'ambiguous' ? picked.slice(0, MAX_CANDIDATES).map((p) => rangeOf(p.start)) : [],
    occurrences: starts.length,
  });

  if (truncated) return result('ambiguous', info);
  const full = info.filter((i) => i.full);
  if (full.length === 1) return result('exact', full);
  if (full.length > 1) return result('ambiguous', full);
  if (info.length === 1) return result('relocated', info);
  const top = Math.max(...info.map((i) => i.score));
  const tied = info.filter((i) => i.score === top);
  if (top > 0 && tied.length === 1) return result('relocated', tied);
  return result('ambiguous', top > 0 ? tied : info);
}
