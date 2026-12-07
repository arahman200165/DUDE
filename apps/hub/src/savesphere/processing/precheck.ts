/**
 * The linear pre-scan (32-SS3, Milestone 896 part B, PD-190). It reads the RAW HTML once, before any DOM exists, and refuses a document a DOM engine would choke on: too many tags,
 * nesting that is too deep, too many attributes in one tag or a single tag that is far too long. The spike measured 3.6 ms on 5 MiB (0.1 to 11 ms across its fixtures) and it refuses every
 * benchmark document that ran a DOM out of memory or into a CPU hang, but three. It allocates only a small stack of tag names. It is a heuristic, not a parser: the child process's heap
 * limit and the parent's wall-clock kill are what bound a document the heuristic lets through.
 */
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

export interface PrecheckLimits {
  maxTags: number;
  maxDepth: number;
  maxAttrsPerTag: number;
  maxTagLength: number;
}

/** The limits of PD-190, calibrated on the spike's synthetic fixtures only (the spike's "Owed" list names the real-world calibration). */
export const PRECHECK_LIMITS: PrecheckLimits = { maxTags: 120_000, maxDepth: 400, maxAttrsPerTag: 200, maxTagLength: 1_048_576 };

export type PrecheckRefusal = 'tag-too-long' | 'too-many-attributes' | 'too-many-tags' | 'too-deep';
export type PrecheckResult = { ok: true; tags: number } | { ok: false; reason: PrecheckRefusal; at: number };

const isAlnum = (ch: number): boolean => (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || (ch >= 48 && ch <= 57);

export function precheckHtml(html: string, limits: PrecheckLimits = PRECHECK_LIMITS): PrecheckResult {
  const stack: string[] = [];
  let tags = 0;
  let i = 0;
  const n = html.length;
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0) break;
    const c = html.charCodeAt(lt + 1);
    if (c === 33 /* ! */) {
      // A comment, a doctype or a CDATA-like declaration. A doctype internal subset (`<!DOCTYPE x [ ... ]>`) is skipped to its `]>`.
      const end = html.startsWith('<!--', lt) ? html.indexOf('-->', lt + 4) : html.indexOf('>', lt + 2);
      i = end < 0 ? n : end + 1;
      if (html.startsWith('<!DOCTYPE', lt) || html.startsWith('<!doctype', lt)) {
        const bracket = html.indexOf('[', lt);
        if (bracket >= 0 && bracket < i) {
          const subsetEnd = html.indexOf(']>', lt);
          i = subsetEnd < 0 ? n : subsetEnd + 2;
        }
      }
      continue;
    }
    const close = c === 47; // '/'
    const nameStart = lt + (close ? 2 : 1);
    let j = nameStart;
    while (j < n && isAlnum(html.charCodeAt(j))) j += 1;
    if (j === nameStart) { i = lt + 1; continue; } // a stray "<" in text
    const name = html.slice(nameStart, j).toLowerCase();
    // Find the end of the tag, honouring quotes, counting attributes as runs of non-space characters.
    let k = j;
    let quote = 0;
    let attrs = 0;
    let inAttr = false;
    while (k < n) {
      const ch = html.charCodeAt(k);
      if (quote !== 0) { if (ch === quote) quote = 0; }
      else if (ch === 34 || ch === 39) quote = ch;
      else if (ch === 62) break;
      else if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 47) inAttr = false;
      else if (!inAttr) { inAttr = true; attrs += 1; }
      if (k - lt > limits.maxTagLength) return { ok: false, reason: 'tag-too-long', at: lt };
      k += 1;
    }
    if (attrs > limits.maxAttrsPerTag) return { ok: false, reason: 'too-many-attributes', at: lt };
    tags += 1;
    if (tags > limits.maxTags) return { ok: false, reason: 'too-many-tags', at: lt };
    if (close) {
      // Pop to the matching open tag when there is one; a stray close tag changes nothing.
      while (stack.length > 0 && stack[stack.length - 1] !== name) {
        if (!stack.includes(name)) break;
        stack.pop();
      }
      if (stack.length > 0 && stack[stack.length - 1] === name) stack.pop();
    } else if (!VOID.has(name) && html.charCodeAt(k - 1) !== 47) {
      stack.push(name);
      if (stack.length > limits.maxDepth) return { ok: false, reason: 'too-deep', at: lt };
      if (name === 'script' || name === 'style') {
        // Raw-text elements: their content holds no tags. Skip to the closing tag.
        const end = html.indexOf(`</${name}`, k);
        i = end < 0 ? n : end;
        stack.pop();
        continue;
      }
    }
    i = k + 1;
  }
  return { ok: true, tags };
}
