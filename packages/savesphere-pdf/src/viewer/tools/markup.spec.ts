import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { AnnotationLayer } from '../../layer.js';
import { ANNOTATION_LIMITS } from '../../limits.js';
import type { Anchor } from '../../types.js';
import { anchorOf, idSource, penStroke } from '../../__fixtures__/annotations.js';
import { pageTransform, rectToQuad, viewportToPage, type PageGeometry } from '../coordinates.js';
import { annotationMarkers, createMarkup, markupFromSelection, snippet } from './markup.js';
import { markupShapes } from './hit-test.js';

const PAGE: PageGeometry = { view: [0, 0, 612, 792], rotate: 0 };
const newLayer = (): AnnotationLayer => new AnnotationLayer(new Y.Doc(), { newId: idSource('m') });

/** A mocked selection: the client rects the text layer would report, turned into anchors the way `selectionToAnchors` does. */
function selectionAt(rotation: number, scale: number): Anchor[] {
  const t = pageTransform(PAGE, scale, rotation);
  const rect = { left: 100, top: 200, right: 260, bottom: 216 };
  return [{ pageIndex: 3, quads: [rectToQuad(t, rect)], quote: { exact: 'selected words', prefix: 'the ', suffix: ' here' } }];
}

describe('markup from a mocked selection', () => {
  it('writes one annotation per page the selection touches, with its colour and time', () => {
    const layer = newLayer();
    const anchors = [...selectionAt(0, 1), anchorOf(4, 'next page')];
    const result = markupFromSelection(layer, { selectionToAnchors: () => anchors }, 'highlight', '#ffe600', 42);
    expect(result).toEqual({ ids: ['m1', 'm2'], pageIndexes: [3, 4] });
    expect(layer.get(3, 'm1')).toMatchObject({ kind: 'highlight', color: '#ffe600', createdAt: 42, anchor: { quote: { exact: 'selected words' } } });
  });

  it('creates nothing, without an error, for an empty selection', () => {
    const layer = newLayer();
    expect(markupFromSelection(layer, { selectionToAnchors: () => [] }, 'underline', '#ff0000', 1)).toEqual({ ids: [], pageIndexes: [] });
    expect(layer.list()).toEqual([]);
  });

  it('keeps the quad on the same glyphs at every rotation and zoom, so the markup reads back where it was made', () => {
    for (const rotation of [0, 90, 180, 270]) {
      for (const scale of [1, 2]) {
        const layer = newLayer();
        const [anchor] = selectionAt(rotation, scale);
        const [id] = createMarkup(layer, [anchor!], 'strikeout', '#00ff00', 1).ids;
        const stored = layer.get(3, id!);
        if (stored?.kind !== 'strikeout') throw new Error('expected a strike-out');
        // Drawn back at the same view, the strike-out is the middle line of the rectangle the reader selected.
        const t = pageTransform(PAGE, scale, rotation);
        const [shape] = markupShapes(t, stored.anchor, 'strikeout');
        if (shape?.type !== 'line') throw new Error('expected a line');
        const horizontal = rotation % 180 === 0;
        const flipped = rotation === 180 || rotation === 270;
        const left = horizontal ? 100 : 100;
        void left;
        const mid = horizontal ? 208 : 130; // the line's cross-axis coordinate in the viewport (the rect's vertical middle at 0 and 180)
        void mid;
        void flipped;
        // The page point under each end maps back into the stored quad's own midline.
        const from = viewportToPage(t, shape.from);
        const to = viewportToPage(t, shape.to);
        const quad = stored.anchor.quads[0]!;
        expect(from[0]).toBeCloseTo((quad[0]! + quad[4]!) / 2, 6);
        expect(from[1]).toBeCloseTo((quad[1]! + quad[5]!) / 2, 6);
        expect(to[0]).toBeCloseTo((quad[2]! + quad[6]!) / 2, 6);
        expect(to[1]).toBeCloseTo((quad[3]! + quad[7]!) / 2, 6);
      }
    }
  });

  it('stops at a limit and says so, keeping what was written', () => {
    const layer = newLayer();
    const many = Array.from({ length: ANNOTATION_LIMITS.maxAnnotationsPerPage + 2 }, () => anchorOf(0));
    const result = createMarkup(layer, many, 'highlight', '#ffe600', 1);
    expect(result.ids).toHaveLength(ANNOTATION_LIMITS.maxAnnotationsPerPage);
    expect(result.error).toBeTypeOf('string');
    expect(layer.list(0)).toHaveLength(ANNOTATION_LIMITS.maxAnnotationsPerPage);
  });

  it('refuses an anchor the model refuses, with its sentence', () => {
    const layer = newLayer();
    const result = createMarkup(layer, [{ pageIndex: 0, quads: [], quote: { exact: 'x', prefix: '', suffix: '' } }], 'highlight', '#ffe600', 1);
    expect(result.ids).toEqual([]);
    expect(result.error).toBeTypeOf('string');
  });
});

describe('annotationMarkers', () => {
  it('lists one marker per annotation and one per inked page, for the outline panel', () => {
    const layer = newLayer();
    const mark = layer.addMarkup({ kind: 'underline', anchor: anchorOf(1, 'quoted'), color: '#00aaff', createdAt: 1 });
    layer.addComment({ pageIndex: 1, target: { annotationId: mark }, text: 'a note', createdAt: 2 });
    layer.addTextBox({ pageIndex: 0, rect: { x: 10, y: 100, width: 80, height: 20 }, text: 'typed', createdAt: 3 });
    layer.pageInk(2).add(penStroke('s1'));
    const markers = annotationMarkers(layer);
    expect(markers).toEqual(
      expect.arrayContaining([
        { id: mark, pageIndex: 1, kind: 'underline', label: 'quoted', color: '#00aaff' },
        expect.objectContaining({ kind: 'comment', pageIndex: 1, label: 'a note' }),
        expect.objectContaining({ kind: 'textbox', pageIndex: 0, label: 'typed' }),
        { id: 'ink-pg2', kind: 'ink', pageIndex: 2, label: '' },
      ]),
    );
    expect(markers).toHaveLength(4);
  });

  it('shortens a long comment for a tooltip', () => {
    expect(snippet('  one\n two  ')).toBe('one two');
    expect(snippet('x'.repeat(100), 10)).toBe(`${'x'.repeat(9)}…`);
  });
});
