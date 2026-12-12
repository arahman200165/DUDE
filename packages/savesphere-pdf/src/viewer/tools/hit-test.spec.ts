import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { AnnotationLayer } from '../../layer.js';
import type { LayerAnnotation } from '../../types.js';
import { anchorOf, idSource } from '../../__fixtures__/annotations.js';
import { pageToViewport, pageTransform, type PageGeometry } from '../coordinates.js';
import {
  annotationsHitByEraser, annotationsInLasso, hitTestAnnotation, markupShapes, markupViewportBox, pointInPolygon, textBoxPartAt,
} from './hit-test.js';

const PAGE: PageGeometry = { view: [0, 0, 612, 792], rotate: 0 };
const ROTATIONS = [0, 90, 180, 270] as const;

function mixedLayer(): { annotations: LayerAnnotation[]; ids: { mark: string; comment: string; box: string; floating: string } } {
  const layer = new AnnotationLayer(new Y.Doc(), { newId: idSource('x') });
  const mark = layer.addMarkup({ kind: 'highlight', anchor: anchorOf(0), color: '#ffe600', createdAt: 1 });
  const comment = layer.addComment({ pageIndex: 0, target: { annotationId: mark }, text: 'attached', createdAt: 2 });
  const box = layer.addTextBox({ pageIndex: 0, rect: { x: 300, y: 300, width: 160, height: 40 }, text: 'box', createdAt: 3 });
  const floating = layer.addComment({ pageIndex: 0, target: { point: [100, 200] }, text: 'floating', createdAt: 4 });
  return { annotations: layer.list(0), ids: { mark, comment, box, floating } };
}

describe('hitTestAnnotation', () => {
  it('finds each kind where the reader sees it, at every rotation', () => {
    const { annotations, ids } = mixedLayer();
    for (const rotation of ROTATIONS) {
      const t = pageTransform(PAGE, 1.5, rotation);
      const middleOfMark = pageToViewport(t, [72 + 50, 700 + 6]);
      expect(hitTestAnnotation(annotations, t, middleOfMark)?.id).toBe(ids.mark);
      const middleOfBox = pageToViewport(t, [380, 280]);
      expect(hitTestAnnotation(annotations, t, middleOfBox)?.id).toBe(ids.box);
      expect(hitTestAnnotation(annotations, t, pageToViewport(t, [500, 100]))).toBeUndefined();
    }
  });

  it('prefers a comment icon over what is under it', () => {
    const { annotations, ids } = mixedLayer();
    const t = pageTransform(PAGE, 1, 0);
    const icon = markupViewportBox(t, annotations.find((a) => a.id === ids.mark && a.kind === 'highlight')!.kind === 'highlight' ? (annotations[0] as Extract<LayerAnnotation, { kind: 'highlight' }>).anchor : anchorOf(0));
    const inIcon: [number, number] = [icon.right + 2 + 9, icon.top + 9];
    expect(hitTestAnnotation(annotations, t, inIcon)?.id).toBe(ids.comment);
  });
});

describe('lasso over mixed kinds', () => {
  it('selects what the loop encloses, whatever the kind, and nothing for a degenerate loop', () => {
    const { annotations, ids } = mixedLayer();
    for (const rotation of ROTATIONS) {
      const t = pageTransform(PAGE, 1, rotation);
      const around = (x0: number, y0: number, x1: number, y1: number) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map((p) => pageToViewport(t, [p[0]!, p[1]!]));
      expect(annotationsInLasso(annotations, t, around(280, 250, 480, 330))).toEqual([ids.box]);
      expect(annotationsInLasso(annotations, t, around(60, 190, 130, 730))).toEqual(expect.arrayContaining([ids.floating, ids.mark]));
      expect(annotationsInLasso(annotations, t, around(60, 190, 130, 730))).not.toContain(ids.box);
      expect(annotationsInLasso(annotations, t, around(0, 0, 612, 792)).sort()).toEqual([ids.mark, ids.comment, ids.box, ids.floating].sort());
      expect(annotationsInLasso(annotations, t, around(500, 20, 600, 60))).toEqual([]);
      expect(annotationsInLasso(annotations, t, [[0, 0], [10, 10]])).toEqual([]);
    }
  });

  it('knows inside from outside for a polygon', () => {
    const square: Array<[number, number]> = [[0, 0], [10, 0], [10, 10], [0, 10]];
    expect(pointInPolygon([5, 5], square)).toBe(true);
    expect(pointInPolygon([15, 5], square)).toBe(false);
  });
});

describe('eraser over mixed kinds', () => {
  it('removes markup and comments the circle touches and a text box only from its edge', () => {
    const { annotations, ids } = mixedLayer();
    for (const rotation of ROTATIONS) {
      const t = pageTransform(PAGE, 1, rotation);
      expect(annotationsHitByEraser(annotations, t, pageToViewport(t, [100, 706]), 4)).toEqual([ids.mark]);
      expect(annotationsHitByEraser(annotations, t, pageToViewport(t, [380, 280]), 4)).toEqual([]);
      expect(annotationsHitByEraser(annotations, t, pageToViewport(t, [380, 300]), 4)).toEqual([ids.box]);
      expect(annotationsHitByEraser(annotations, t, pageToViewport(t, [500, 100]), 4)).toEqual([]);
    }
  });

  it('reports which part of a text box a point is on', () => {
    const { annotations, ids } = mixedLayer();
    const t = pageTransform(PAGE, 1, 90);
    const box = annotations.find((a) => a.id === ids.box)!;
    expect(textBoxPartAt(box, t, pageToViewport(t, [380, 280]))).toBe('inside');
    expect(textBoxPartAt(annotations.find((a) => a.id === ids.mark)!, t, [0, 0])).toBeNull();
  });
});

describe('markupShapes', () => {
  it('fills a polygon for a highlight, underlines the bottom edge and strikes the middle, whatever the rotation', () => {
    for (const rotation of ROTATIONS) {
      const t = pageTransform(PAGE, 2, rotation);
      const anchor = anchorOf(0);
      const [shape] = markupShapes(t, anchor, 'highlight');
      expect(shape?.type).toBe('polygon');
      const [under] = markupShapes(t, anchor, 'underline');
      const [strike] = markupShapes(t, anchor, 'strikeout');
      // The quad is x 72..172, y 700..712 in user space; the bottom edge is y 700, the middle y 706.
      const bottomLeft = pageToViewport(t, [72, 700]);
      const bottomRight = pageToViewport(t, [172, 700]);
      const midLeft = pageToViewport(t, [72, 706]);
      const midRight = pageToViewport(t, [172, 706]);
      if (under?.type !== 'line' || strike?.type !== 'line') throw new Error('expected lines');
      expect(under.from[0]).toBeCloseTo(bottomLeft[0], 6);
      expect(under.from[1]).toBeCloseTo(bottomLeft[1], 6);
      expect(under.to[0]).toBeCloseTo(bottomRight[0], 6);
      expect(under.to[1]).toBeCloseTo(bottomRight[1], 6);
      expect(strike.from[0]).toBeCloseTo(midLeft[0], 6);
      expect(strike.from[1]).toBeCloseTo(midLeft[1], 6);
      expect(strike.to[0]).toBeCloseTo(midRight[0], 6);
      expect(strike.to[1]).toBeCloseTo(midRight[1], 6);
    }
  });
});
