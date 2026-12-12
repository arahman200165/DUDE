import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { AnnotationLayer } from '@dude-devtools/savesphere-pdf/annotations';
import type { Stroke } from '@dude-devtools/savesphere-ink';
import { buildExportPlan } from './export-plan.js';

let n = 0;
const newId = (): string => `a${(n += 1)}`;
const stroke = (id: string, color = '#112233', tool: Stroke['tool'] = 'pen'): Stroke => ({
  id, tool, brush: (tool === 'pen' ? 'pressure-pen' : 'highlighter') as Stroke['brush'], size: 2, color, startTime: 0,
  points: [{ x: 10, y: 10, t: 0, pressure: 0.5, tilt: 0, orientation: 0 }, { x: 20, y: 30, t: 5, pressure: 0.5, tilt: 0, orientation: 0 }],
});
const quad = [72, 720, 200, 720, 72, 706, 200, 706] as [number, number, number, number, number, number, number, number];

describe('buildExportPlan', () => {
  it('is empty for an empty layer', () => {
    expect(buildExportPlan(new Y.Doc())).toEqual({ pages: [], annotations: 0, skipped: 0 });
  });

  it('reads markup with its attached comments, notes, text boxes and ink per page, in page order', () => {
    const doc = new Y.Doc();
    const layer = new AnnotationLayer(doc, { newId });
    const h = layer.addMarkup({ kind: 'highlight', anchor: { pageIndex: 2, quads: [quad], quote: { exact: 'x', prefix: '', suffix: '' } } });
    layer.addComment({ pageIndex: 2, target: { annotationId: h }, text: 'first' });
    layer.addComment({ pageIndex: 2, target: { annotationId: h }, text: 'second' });
    layer.addComment({ pageIndex: 0, target: { point: [30, 40] }, text: 'a note' });
    layer.addTextBox({ pageIndex: 0, rect: { x: 10, y: 200, width: 100, height: 40 }, fontSize: 12, text: 'boxed' });
    layer.pageInk(1).add(stroke('s1', '#ff0000'));
    layer.pageInk(1).add(stroke('s2', 'auto', 'highlighter'));
    const plan = buildExportPlan(doc);
    expect(plan.pages.map((p) => p.pageIndex)).toEqual([0, 1, 2]);
    expect(plan.annotations).toBe(1 + 1 + 1 + 2);
    expect(plan.pages[2]!.markup[0]).toMatchObject({ kind: 'highlight', comment: 'first\n\nsecond', quads: [quad] });
    expect(plan.pages[0]!.notes[0]).toMatchObject({ point: [30, 40], text: 'a note' });
    expect(plan.pages[0]!.textBoxes[0]).toMatchObject({ text: 'boxed', x: 10, y: 200, width: 100, height: 40, fontSize: 12 });
    expect(plan.pages[1]!.ink.map((s) => [s.color, s.highlighter])).toEqual([['#ff0000', false], ['#000000', true]]);
    expect(plan.pages[1]!.ink[0]!.points).toEqual([[10, 10], [20, 30]]);
  });

  it('counts what it leaves out (an empty comment or text box) instead of failing', () => {
    const doc = new Y.Doc();
    const layer = new AnnotationLayer(doc, { newId });
    layer.addComment({ pageIndex: 0, target: { point: [1, 1] }, text: '   ' });
    layer.addTextBox({ pageIndex: 0, rect: { x: 0, y: 10, width: 50, height: 20 }, fontSize: 12, text: '' });
    layer.addComment({ pageIndex: 0, target: { point: [2, 2] }, text: 'kept' });
    const plan = buildExportPlan(doc);
    expect(plan.skipped).toBe(2);
    expect(plan.annotations).toBe(1);
  });
});
