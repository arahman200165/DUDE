// Text-markup anchors over pdf.js text content. DOM-free: works from getTextContent() items.
// An anchor = { v:1, pageIndex, quads: number[][8] in PDF USER SPACE (TL,TR,BL,BR per line run), quote, prefix, suffix }.
// Quads are in user space (before page /Rotate and before any viewport scale), so zoom and rotation never invalidate them;
// the quote + prefix/suffix re-find the text when the quads no longer sit on it (a re-extraction that moved things).

/** Concatenate text items the way a selection sees them: no separator inside a line, '\n' after an item with hasEOL. */
export function buildPageText(textContent) {
  const runs = []; let text = '';
  textContent.items.forEach((item, itemIndex) => {
    if (typeof item.str !== 'string') return; // marked-content markers
    const start = text.length; text += item.str;
    runs.push({ item, itemIndex, start, end: text.length });
    if (item.hasEOL) text += '\n';
  });
  return { text, runs, styles: textContent.styles };
}

const hyp = (x, y) => Math.hypot(x, y) || 1;
/** Per-character advance weights inside one item. `measure(str, item, style)` returns the width of a prefix; default = char count. */
function prefixFraction(item, style, k, measure) {
  const n = item.str.length; if (!n) return 0;
  if (!measure) return k / n;
  const total = measure(item.str, item, style); return total ? measure(item.str.slice(0, k), item, style) / total : k / n;
}
/** Quad (TL,TR,BL,BR) in user space of chars [i,j) of one run. */
export function runQuad(run, styles, i, j, measure) {
  const { item } = run; const [a, b, c, d, e, f] = item.transform;
  const style = styles?.[item.fontName] ?? {};
  const ux = a / hyp(a, b), uy = b / hyp(a, b); // along the baseline
  const vx = c / hyp(c, d), vy = d / hyp(c, d); // up
  const size = hyp(c, d);
  const asc = (style.ascent ?? 0.8) * size, desc = -(style.descent ?? -0.2) * size;
  const x0 = prefixFraction(item, style, i, measure) * item.width, x1 = prefixFraction(item, style, j, measure) * item.width;
  const P = (x, y) => [e + ux * x + vx * y, f + uy * x + vy * y];
  return [...P(x0, asc), ...P(x1, asc), ...P(x0, -desc), ...P(x1, -desc)];
}

/** Anchor for the char range [start,end) of the page text (what a DOM selection maps to). */
export function anchorFromRange(pageIndex, pt, start, end, { measure, context = 24 } = {}) {
  const quads = [];
  for (const run of pt.runs) {
    const i = Math.max(start, run.start), j = Math.min(end, run.end);
    if (j > i && run.item.str.slice(i - run.start, j - run.start).trim()) quads.push(runQuad(run, pt.styles, i - run.start, j - run.start, measure));
  }
  // merge adjacent runs on one line (same baseline) into one quad
  const merged = [];
  for (const q of quads) {
    const last = merged[merged.length - 1];
    if (last && Math.abs(last[5] - q[5]) < 0.5 && Math.abs(last[7] - q[7]) < 0.5 && Math.abs(q[0] - last[2]) < 2) { last[2] = q[2]; last[3] = q[3]; last[6] = q[6]; last[7] = q[7]; }
    else merged.push([...q]);
  }
  return { v: 1, pageIndex, quads: merged, quote: pt.text.slice(start, end), prefix: pt.text.slice(Math.max(0, start - context), start), suffix: pt.text.slice(end, end + context) };
}

/** Does the point lie in the parallelogram TL,TR,BL,BR? */
function inQuad(px, py, q) {
  const ex = q[2] - q[0], ey = q[3] - q[1], fx = q[4] - q[0], fy = q[5] - q[1];
  const dx = px - q[0], dy = py - q[1]; const det = ex * fy - ey * fx; if (!det) return false;
  const s = (dx * fy - dy * fx) / det, t = (ex * dy - ey * dx) / det;
  return s >= 0 && s <= 1 && t >= 0 && t <= 1;
}
/** Char range of the page text whose character mid-points fall inside the quads. */
export function charsInQuads(pt, quads, measure) {
  let lo = Infinity, hi = -Infinity;
  for (const run of pt.runs) for (let k = 0; k < run.item.str.length; k++) {
    const q = runQuad(run, pt.styles, k, k + 1, measure);
    const mx = (q[0] + q[2] + q[4] + q[6]) / 4, my = (q[1] + q[3] + q[5] + q[7]) / 4;
    if (quads.some((Q) => inQuad(mx, my, Q))) { lo = Math.min(lo, run.start + k); hi = Math.max(hi, run.start + k + 1); }
  }
  return hi > lo ? [lo, hi] : null;
}

const norm = (s) => s.replace(/\s+/g, ' ').trim();
/** Re-resolve an anchor against freshly extracted text. exact = the text under the stored quads is the quote;
 *  relocated = the quote (disambiguated by prefix/suffix) was found elsewhere on the page; lost = not found. */
export function resolveAnchor(anchor, pt, { measure } = {}) {
  const under = charsInQuads(pt, anchor.quads, measure);
  if (under && norm(pt.text.slice(under[0], under[1])) === norm(anchor.quote)) return { status: 'exact', quads: anchor.quads, range: under };
  const hits = []; let from = 0; for (;;) { const k = pt.text.indexOf(anchor.quote, from); if (k < 0) break; hits.push(k); from = k + 1; }
  if (!hits.length) return { status: 'lost' };
  const score = (k) => (pt.text.slice(Math.max(0, k - anchor.prefix.length), k).endsWith(anchor.prefix) ? 2 : 0) + (pt.text.startsWith(anchor.suffix, k + anchor.quote.length) ? 1 : 0);
  hits.sort((x, y) => score(y) - score(x));
  const k = hits[0];
  if (hits.length > 1 && score(k) === score(hits[1])) return { status: 'ambiguous', candidates: hits.length };
  const re = anchorFromRange(anchor.pageIndex, pt, k, k + anchor.quote.length, { measure });
  return { status: 'relocated', quads: re.quads, range: [k, k + anchor.quote.length] };
}

/** Quads to viewport pixel quads for the current zoom/rotation: pure math on the pdf.js viewport. */
export function quadsToViewport(quads, viewport) {
  return quads.map((q) => { const out = []; for (let i = 0; i < 8; i += 2) out.push(...viewport.convertToViewportPoint(q[i], q[i + 1])); return out; });
}
/** The standard QuadPoints/Rect for an exported annotation (Acrobat order TL,TR,BL,BR and a covering Rect). */
export function quadsToPdfAnnotation(quads) {
  const xs = quads.flatMap((q) => [q[0], q[2], q[4], q[6]]), ys = quads.flatMap((q) => [q[1], q[3], q[5], q[7]]);
  return { QuadPoints: quads.flat(), Rect: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] };
}
