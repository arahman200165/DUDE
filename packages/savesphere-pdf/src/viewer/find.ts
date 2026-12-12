/**
 * Find in the document for the PDF viewer (32-SS4, Milestone 977, PD-225). Pure and bounded: a page's text is the text-layer items joined (a line end becomes a newline), a search is a
 * case-insensitive substring scan over that text, and every ceiling is explicit (`FIND_LIMITS`). The controller walks the pages through a `getPageText` function it is given, so it runs over
 * pdf.js in the viewer and over plain strings in a spec.
 */

export const FIND_LIMITS = {
  /** The most matches kept; the count then reads "at least". */
  maxMatches: 2_000,
  /** The longest query searched. */
  maxQueryChars: 200,
  /** The most characters of page text scanned for one query across the document; the search then stops and says so. */
  maxScannedChars: 20_000_000,
} as const;

/** The text of one page and where each text-layer item starts in it. */
export interface PageTextIndex {
  readonly text: string;
  /** `itemStarts[i]` is the offset of the i-th text item (items with a `str`, in text-layer order); `itemLengths[i]` its length. */
  readonly itemStarts: readonly number[];
  readonly itemLengths: readonly number[];
}

interface TextItemLike {
  str?: unknown;
  hasEOL?: unknown;
}

/** Builds the page text from pdf.js text items: an item without a `str` (marked content) is skipped, an item with `hasEOL` is followed by a newline. */
export function buildPageTextIndex(items: readonly TextItemLike[]): PageTextIndex {
  const itemStarts: number[] = [];
  const itemLengths: number[] = [];
  const parts: string[] = [];
  let offset = 0;
  for (const item of items) {
    if (typeof item.str !== 'string') continue;
    itemStarts.push(offset);
    itemLengths.push(item.str.length);
    parts.push(item.str);
    offset += item.str.length;
    if (item.hasEOL === true) {
      parts.push('\n');
      offset += 1;
    }
  }
  return { text: parts.join(''), itemStarts, itemLengths };
}

/** A half-open range of UTF-16 offsets into a page's text. */
export interface TextSpan {
  start: number;
  end: number;
}

/** One match: the page and the range in that page's text. */
export interface FindMatch extends TextSpan {
  pageIndex: number;
}

/** Folds text for a case-insensitive scan without changing any offset: letters lower-cased one code unit at a time, every whitespace and non-breaking space a plain space. */
export function foldForSearch(text: string, caseSensitive = false): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (/\s| /.test(ch)) {
      out += ' ';
      continue;
    }
    if (caseSensitive) {
      out += ch;
      continue;
    }
    const lower = ch.toLowerCase();
    out += lower.length === 1 ? lower : ch;
  }
  return out;
}

/** The query as it is searched: trimmed, runs of whitespace one space, cut to `maxQueryChars`. An empty result means "nothing to find". */
export const normalizeQuery = (query: string): string => query.replace(/\s+/g, ' ').trim().slice(0, FIND_LIMITS.maxQueryChars);

/** Every non-overlapping occurrence of the query in a page's text, at most `limit`. */
export function findInText(text: string, query: string, options: { caseSensitive?: boolean; limit?: number } = {}): TextSpan[] {
  const needle = foldForSearch(normalizeQuery(query), options.caseSensitive);
  if (needle === '') return [];
  const hay = foldForSearch(text, options.caseSensitive);
  const limit = options.limit ?? FIND_LIMITS.maxMatches;
  const out: TextSpan[] = [];
  let from = 0;
  while (out.length < limit) {
    const at = hay.indexOf(needle, from);
    if (at < 0) break;
    out.push({ start: at, end: at + needle.length });
    from = at + needle.length;
  }
  return out;
}

/** The pieces of text-layer items a match covers: item index and the range inside that item's own string. Newlines between items are not part of any item. */
export function spanToItemRanges(index: PageTextIndex, span: TextSpan): { item: number; start: number; end: number }[] {
  const { itemStarts, itemLengths } = index;
  const out: { item: number; start: number; end: number }[] = [];
  if (itemStarts.length === 0) return out;
  // The last item that starts at or before the span's start.
  let lo = 0;
  let hi = itemStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (itemStarts[mid] <= span.start) lo = mid;
    else hi = mid - 1;
  }
  for (let i = lo; i < itemStarts.length && itemStarts[i] < span.end; i++) {
    const start = Math.max(span.start, itemStarts[i]) - itemStarts[i];
    const end = Math.min(span.end, itemStarts[i] + itemLengths[i]) - itemStarts[i];
    if (end > start) out.push({ item: i, start, end });
  }
  return out;
}

export interface FindState {
  readonly query: string;
  /** Matches found so far, in page then offset order. */
  readonly count: number;
  /** The selected match, 0-based, or -1 for none. */
  readonly current: number;
  /** True while pages are still being scanned. */
  readonly searching: boolean;
  /** True when a ceiling stopped the search: the count is "at least". */
  readonly truncated: boolean;
  readonly pagesScanned: number;
  readonly pageCount: number;
}

export const EMPTY_FIND_STATE: FindState = { query: '', count: 0, current: -1, searching: false, truncated: false, pagesScanned: 0, pageCount: 0 };

/**
 * The document search. `search` scans page by page (yielding between pages, so scrolling stays live), keeps at most `maxMatches` and at most `maxScannedChars` of text per query, and calls `onChange`
 * with the new state after each page. The first match at or after `startPage` becomes the current one as soon as it is known (else the first match of the document at the end). A new `search`,
 * `clear` or `cancel` stops the previous scan.
 */
export class FindController {
  private run = 0;
  private matchList: FindMatch[] = [];
  private currentIndex = -1;
  private stateValue: FindState = EMPTY_FIND_STATE;

  constructor(
    private readonly pageCount: number,
    private readonly getPageText: (pageIndex: number) => Promise<string>,
    private readonly onChange: (state: FindState, matches: readonly FindMatch[]) => void,
    private readonly yieldTurn: () => Promise<void> = () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
  ) {}

  get state(): FindState {
    return this.stateValue;
  }

  get matches(): readonly FindMatch[] {
    return this.matchList;
  }

  async search(query: string, options: { caseSensitive?: boolean; startPage?: number } = {}): Promise<FindState> {
    const run = ++this.run;
    const normalized = normalizeQuery(query);
    this.matchList = [];
    this.currentIndex = -1;
    if (normalized === '') {
      this.publish({ ...EMPTY_FIND_STATE, pageCount: this.pageCount });
      return this.stateValue;
    }
    const startPage = Math.min(Math.max(0, options.startPage ?? 0), Math.max(0, this.pageCount - 1));
    let scanned = 0;
    let chars = 0;
    let truncated = false;
    this.publish({ query: normalized, count: 0, current: -1, searching: true, truncated: false, pagesScanned: 0, pageCount: this.pageCount });
    for (let page = 0; page < this.pageCount; page++) {
      if (run !== this.run) return this.stateValue;
      let text = '';
      try {
        text = await this.getPageText(page);
      } catch {
        text = '';
      }
      if (run !== this.run) return this.stateValue;
      chars += text.length;
      if (chars > FIND_LIMITS.maxScannedChars) {
        truncated = true;
        break;
      }
      const room = FIND_LIMITS.maxMatches - this.matchList.length;
      for (const span of findInText(text, normalized, { caseSensitive: options.caseSensitive, limit: room })) this.matchList.push({ pageIndex: page, ...span });
      if (this.matchList.length >= FIND_LIMITS.maxMatches) truncated = true;
      scanned = page + 1;
      if (this.currentIndex < 0) {
        const at = this.matchList.findIndex((m) => m.pageIndex >= startPage);
        if (at >= 0) this.currentIndex = at;
      }
      this.publish({ query: normalized, count: this.matchList.length, current: this.currentIndex, searching: true, truncated, pagesScanned: scanned, pageCount: this.pageCount });
      if (truncated) break;
      await this.yieldTurn();
    }
    if (run !== this.run) return this.stateValue;
    if (this.currentIndex < 0 && this.matchList.length > 0) this.currentIndex = 0;
    this.publish({ query: normalized, count: this.matchList.length, current: this.currentIndex, searching: false, truncated, pagesScanned: scanned, pageCount: this.pageCount });
    return this.stateValue;
  }

  /** Moves to the next match, wrapping; returns it. */
  next(): FindMatch | null {
    return this.move(1);
  }

  previous(): FindMatch | null {
    return this.move(-1);
  }

  /** Stops a running scan and forgets the matches. */
  clear(): void {
    this.run++;
    this.matchList = [];
    this.currentIndex = -1;
    this.publish({ ...EMPTY_FIND_STATE, pageCount: this.pageCount });
  }

  cancel(): void {
    this.run++;
  }

  private move(direction: 1 | -1): FindMatch | null {
    const count = this.matchList.length;
    if (count === 0) return null;
    this.currentIndex = this.currentIndex < 0 ? (direction === 1 ? 0 : count - 1) : (this.currentIndex + direction + count) % count;
    this.publish({ ...this.stateValue, current: this.currentIndex });
    return this.matchList[this.currentIndex];
  }

  private publish(state: FindState): void {
    this.stateValue = state;
    this.onChange(state, this.matchList);
  }
}
