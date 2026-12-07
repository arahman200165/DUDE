// Linear pre-scan that refuses HTML a DOM engine would choke on, BEFORE any DOM is built (proof 2). No allocation beyond a small stack.
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
export const PRECHECK_LIMITS = { maxTags: 120_000, maxDepth: 400, maxAttrsPerTag: 200, maxTagLength: 1_048_576 };

export function precheckHtml(html, limits = PRECHECK_LIMITS) {
  const stack = [];
  let tags = 0;
  let i = 0;
  const n = html.length;
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0) break;
    const c = html.charCodeAt(lt + 1);
    if (c === 33 /* ! */) { const end = html.startsWith('<!--', lt) ? html.indexOf('-->', lt + 4) : html.indexOf('>', lt + 2); i = end < 0 ? n : end + 1; if (html.startsWith('<!DOCTYPE', lt) || html.startsWith('<!doctype', lt)) { const b = html.indexOf('[', lt); if (b >= 0 && b < i) { /* internal subset: skip to ]> */ const e = html.indexOf(']>', lt); i = e < 0 ? n : e + 2; } } continue; }
    const close = c === 47; // '/'
    const nameStart = lt + (close ? 2 : 1);
    let j = nameStart;
    while (j < n) { const ch = html.charCodeAt(j); if ((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || (ch >= 48 && ch <= 57)) j++; else break; }
    if (j === nameStart) { i = lt + 1; continue; } // a stray "<" in text
    const name = html.slice(nameStart, j).toLowerCase();
    // find the end of the tag, honouring quotes
    let k = j; let quote = 0; let attrs = 0; let inAttr = false;
    while (k < n) {
      const ch = html.charCodeAt(k);
      if (quote) { if (ch === quote) quote = 0; }
      else if (ch === 34 || ch === 39) quote = ch;
      else if (ch === 62) break;
      else if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 47) inAttr = false;
      else if (!inAttr) { inAttr = true; attrs++; }
      if (k - lt > limits.maxTagLength) return { ok: false, reason: 'tag-too-long', at: lt };
      k++;
    }
    if (attrs > limits.maxAttrsPerTag) return { ok: false, reason: 'too-many-attributes', at: lt };
    tags++;
    if (tags > limits.maxTags) return { ok: false, reason: 'too-many-tags', at: lt };
    if (close) { while (stack.length && stack[stack.length - 1] !== name) { if (stack.length > 0 && !stack.includes(name)) break; stack.pop(); } if (stack.length && stack[stack.length - 1] === name) stack.pop(); }
    else if (!VOID.has(name) && html.charCodeAt(k - 1) !== 47) { stack.push(name); if (stack.length > limits.maxDepth) return { ok: false, reason: 'too-deep', at: lt }; if (name === 'script' || name === 'style') { const e = html.indexOf('</' + name, k); i = e < 0 ? n : e; stack.pop(); continue; } }
    i = k + 1;
  }
  return { ok: true, tags, maxDepthSeen: undefined };
}
