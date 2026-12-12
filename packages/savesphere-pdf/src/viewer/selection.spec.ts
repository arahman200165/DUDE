// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { ANNOTATION_LIMITS } from '../limits.js';
import { pageTransform } from './coordinates.js';
import { buildPageTextIndex } from './find.js';
import { anchorsFromSelection, mergeLineRects, quoteAround, textOffsetOfBoundary, type SelectionPage } from './selection.js';

describe('mergeLineRects', () => {
  it('drops tiny and contained boxes and joins boxes on the same line', () => {
    const merged = mergeLineRects([
      { left: 10, top: 10, right: 50, bottom: 22 },
      { left: 50.5, top: 10.5, right: 90, bottom: 22 },
      { left: 20, top: 11, right: 30, bottom: 21 },
      { left: 10, top: 30, right: 60, bottom: 42 },
      { left: 0, top: 0, right: 0.2, bottom: 5 },
      { left: Number.NaN, top: 0, right: 5, bottom: 5 },
    ]);
    expect(merged).toEqual([{ left: 10, top: 10, right: 90, bottom: 22 }, { left: 10, top: 30, right: 60, bottom: 42 }]);
  });

  it('joins boxes of a rotated page that stack in a column, and keeps lines apart', () => {
    const merged = mergeLineRects([{ left: 10, top: 10, right: 22, bottom: 50 }, { left: 10, top: 50.5, right: 22, bottom: 90 }, { left: 40, top: 10, right: 52, bottom: 50 }]);
    expect(merged).toEqual([{ left: 10, top: 10, right: 22, bottom: 90 }, { left: 40, top: 10, right: 52, bottom: 50 }]);
  });

  it('keeps at most the quad limit', () => {
    const rects = Array.from({ length: 200 }, (_, i) => ({ left: 0, top: i * 20, right: 100, bottom: i * 20 + 12 }));
    expect(mergeLineRects(rects)).toHaveLength(ANNOTATION_LIMITS.maxQuadsPerAnnotation);
  });
});

describe('quoteAround', () => {
  const text = 'The quick brown fox jumps over the lazy dog.';
  it('takes the quote with its context and trims whitespace', () => {
    const q = quoteAround(text, 3, 16)!;
    expect(q.quote).toEqual({ exact: 'quick brown', prefix: 'The ', suffix: ' fox jumps over the lazy dog.' });
    expect([q.start, q.end]).toEqual([4, 15]);
    expect(quoteAround(text, 0, 3)!.quote.prefix).toBe('');
    expect(quoteAround(text, text.length - 4, text.length)!.quote.suffix).toBe('');
  });

  it('limits the context and the quote, and refuses a blank selection', () => {
    const long = 'x'.repeat(5000);
    const q = quoteAround(long, 1000, 4000)!;
    expect(q.quote.exact).toHaveLength(ANNOTATION_LIMITS.maxQuoteChars);
    expect(q.quote.prefix).toHaveLength(ANNOTATION_LIMITS.maxContextChars);
    expect(q.quote.suffix).toHaveLength(ANNOTATION_LIMITS.maxContextChars);
    expect(quoteAround('a   b', 1, 4)).toBeNull();
    expect(quoteAround('abc', 2, 2)).toBeNull();
  });
});

/** A text layer of three items on two lines, as pdf.js builds one. */
function layer() {
  document.body.replaceChildren();
  const page = document.createElement('div');
  const textLayer = document.createElement('div');
  textLayer.className = 'textLayer';
  const strs = ['Hello ', 'brave', 'new world'];
  const divs = strs.map((s) => {
    const span = document.createElement('span');
    span.textContent = s;
    textLayer.appendChild(span);
    return span;
  });
  page.appendChild(textLayer);
  document.body.appendChild(page);
  const index = buildPageTextIndex([{ str: strs[0] }, { str: strs[1], hasEOL: true }, { str: strs[2] }]);
  return { page, textLayer, divs, index };
}

describe('textOffsetOfBoundary (DOM)', () => {
  it('maps a boundary inside an item, a split item and the layer itself to a page-text offset', () => {
    const { textLayer, divs, index } = layer();
    const p = { textDivs: divs, index };
    expect(index.text).toBe('Hello brave\nnew world');
    expect(textOffsetOfBoundary(p, divs[1].firstChild!, 2)).toBe(8);
    expect(textOffsetOfBoundary(p, divs[2].firstChild!, 3)).toBe(15);
    // a highlight split the item into text, span, text: the offset still counts every character before the boundary
    divs[1].replaceChildren(document.createTextNode('br'), Object.assign(document.createElement('span'), { textContent: 'av' }), document.createTextNode('e'));
    expect(textOffsetOfBoundary(p, divs[1].lastChild!, 1)).toBe(12 - 1);
    expect(textOffsetOfBoundary(p, divs[1].childNodes[1].firstChild!, 1)).toBe(6 + 3);
    // a boundary in the layer element: before the item at that child index
    expect(textOffsetOfBoundary(p, textLayer, 0)).toBe(0);
    expect(textOffsetOfBoundary(p, textLayer, 2)).toBe(12);
    expect(textOffsetOfBoundary(p, textLayer, 3)).toBe(index.text.length);
  });
});

describe('anchorsFromSelection (DOM)', () => {
  it('makes one anchor per touched page with quads in user space and the quote with context', () => {
    const { page, textLayer, divs, index } = layer();
    // jsdom has no layout: give the page a position and the range its rectangles.
    page.getBoundingClientRect = () => ({ left: 100, top: 50, right: 700, bottom: 850, width: 600, height: 800, x: 100, y: 50, toJSON: () => ({}) });
    const transform = pageTransform({ view: [0, 0, 600, 800], rotate: 0 }, 1, 0);
    const range = document.createRange();
    range.setStart(divs[0].firstChild!, 2);
    range.setEnd(divs[1].firstChild!, 5);
    const original = Range.prototype.getClientRects;
    Range.prototype.getClientRects = () => [{ left: 172, top: 100, right: 200, bottom: 112 }, { left: 200.5, top: 100.4, right: 240, bottom: 112 }] as unknown as DOMRectList;
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    const pages: SelectionPage[] = [{ pageIndex: 4, element: page, textLayer, textDivs: divs, index, transform }];
    let anchors;
    try {
      anchors = anchorsFromSelection(selection, pages);
    } finally {
      Range.prototype.getClientRects = original;
    }
    expect(anchors).toHaveLength(1);
    expect(anchors[0].pageIndex).toBe(4);
    expect(anchors[0].quote).toEqual({ exact: 'llo brave', prefix: 'He', suffix: '\nnew world' });
    // one merged line: viewport x 72..140, y 50..62 -> user space x 72..140, y 750..738
    expect(anchors[0].quads).toEqual([[72, 750, 140, 750, 72, 738, 140, 738]]);
    // nothing selected or a collapsed selection is no anchor
    selection.collapseToStart();
    expect(anchorsFromSelection(selection, pages)).toEqual([]);
    expect(anchorsFromSelection(null, pages)).toEqual([]);
  });
});
