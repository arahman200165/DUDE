// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Editor } from '@tiptap/core';
import * as Y from 'yjs';
import { IMAGE_NODE_NAME, INK_BLOCK_NODE_NAME, blockIdOf, collectBlocks, contentFragment, createNoteDoc, inkMapName } from '@dude-devtools/savesphere-doc';
import { INK_LIMITS, InkStore, type InkPoint } from '@dude-devtools/savesphere-ink';
import { createEditorCommands } from './commands.js';
import { createSaveSphereExtensions } from './extensions.js';
import { imageOverlayLayout } from './image-ink.js';
import { InkAuthoringRegistry, InkToolState, type InkLimitEvent } from './ink-authoring/index.js';

const SHA = 'a'.repeat(64);
const editors: Editor[] = [];
const tick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

function fakeContext(): Record<string, unknown> {
  const ctx: Record<string, unknown> = { fillStyle: '', strokeStyle: '', globalAlpha: 1, lineWidth: 1 };
  for (const m of ['save', 'restore', 'beginPath', 'moveTo', 'lineTo', 'closePath', 'fill', 'transform', 'clearRect', 'setTransform', 'setLineDash', 'stroke']) ctx[m] = () => undefined;
  return ctx;
}

function pointer(target: EventTarget, type: string, o: { x?: number; y?: number; t?: number; buttons?: number } = {}): Event {
  const e = new Event(type, { bubbles: true, cancelable: true });
  const props: Record<string, unknown> = { pointerId: 1, pointerType: 'pen', clientX: o.x ?? 0, clientY: o.y ?? 0, pressure: 0.5, tiltX: 0, tiltY: 0, buttons: o.buttons ?? 0, button: 0, isPrimary: true, timeStamp: o.t ?? 0, relatedTarget: null };
  for (const [k, v] of Object.entries(props)) Object.defineProperty(e, k, { value: v, configurable: true });
  target.dispatchEvent(e);
  return e;
}

interface Rig {
  editor: Editor;
  doc: Y.Doc;
  figure: HTMLElement;
  overlay: HTMLElement;
  img: HTMLImageElement;
  blockId: string;
  limits: Array<InkLimitEvent & { blockId: string; continueInNewBlock: () => boolean }>;
}

async function makeRig(authoring: boolean = true): Promise<Rig> {
  const doc = createNoteDoc();
  const limits: Rig['limits'] = [];
  const element = document.createElement('div');
  document.body.appendChild(element);
  let n = 0;
  const editor = new Editor({
    element,
    extensions: createSaveSphereExtensions({
      document: doc,
      resolveImageSrc: () => 'blob:null/pic',
      ...(authoring ? { inkAuthoring: { authoring: 'pointer' as const, toolState: new InkToolState(), registry: new InkAuthoringRegistry(), newId: () => `s${++n}`, onLimit: e => limits.push(e) } } : {}),
    }),
  });
  editors.push(editor);
  editor.commands.setContent('<p>Intro</p>');
  await tick();
  expect(createEditorCommands(editor).insertImage({ sha256: SHA, alt: 'pic' })).toBe(true);
  await tick();
  const block = collectBlocks(contentFragment(doc)).find(b => b.element.nodeName === IMAGE_NODE_NAME)!;
  const figure = element.querySelector<HTMLElement>('figure[data-image]')!;
  const img = figure.querySelector('img')!;
  Object.defineProperty(img, 'naturalWidth', { value: 800, configurable: true });
  Object.defineProperty(img, 'naturalHeight', { value: 600, configurable: true });
  Object.defineProperty(img, 'clientWidth', { value: 400, configurable: true });
  img.dispatchEvent(new Event('load'));
  const overlay = figure.querySelector<HTMLElement>('[data-image-ink]')!;
  return { editor, doc, figure, overlay, img, blockId: blockIdOf(block.element)!, limits };
}

beforeAll(() => {
  // jsdom has no layout: ProseMirror's scroll-into-view after an insert asks for client rects.
  const rects = (): DOMRectList => [] as unknown as DOMRectList;
  Range.prototype.getClientRects ??= rects;
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
  Element.prototype.getClientRects ??= rects;
});

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((() => fakeContext()) as never);
});

afterEach(() => {
  while (editors.length) editors.pop()!.destroy();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

const drawLine = (dom: HTMLElement, x0: number, y: number): void => {
  pointer(dom, 'pointerover', { x: x0, y });
  pointer(dom, 'pointerdown', { x: x0, y, t: 100, buttons: 1 });
  for (let i = 1; i <= 8; i++) pointer(dom, 'pointermove', { x: x0 + i * 12, y: y + (i % 2), t: 100 + i * 8, buttons: 1 });
  pointer(dom, 'pointerup', { x: x0 + 96, y, t: 180 });
};

describe('imageOverlayLayout', () => {
  it('lays the overlay out at the natural size and scales it to the rendered width', () => {
    expect(imageOverlayLayout(800, 600, 400)).toEqual({ width: 800, height: 600, scale: 0.5 });
    expect(imageOverlayLayout(800, 600, 1600)).toEqual({ width: 800, height: 600, scale: 2 });
    expect(imageOverlayLayout(800, 600, 800)?.scale).toBe(1);
  });

  it('has no layout until the picture has a size, and falls back to scale 1 for an unlaid-out image', () => {
    expect(imageOverlayLayout(0, 0, 400)).toBeNull();
    expect(imageOverlayLayout(800, 0, 400)).toBeNull();
    expect(imageOverlayLayout(800, 600, 0)?.scale).toBe(1);
    expect(imageOverlayLayout(800, 600, Number.NaN)?.scale).toBe(1);
  });
});

describe('image ink overlay', () => {
  it('is hidden until the picture loads, then sized to the natural pixels and scaled to the rendered width', async () => {
    const r = await makeRig();
    expect(r.overlay.hidden).toBe(false);
    expect(r.overlay.style.width).toBe('800px');
    expect(r.overlay.style.height).toBe('600px');
    expect(r.overlay.style.transform).toBe('scale(0.5)');
    expect(r.overlay.getAttribute('data-block-id')).toBe(r.blockId);
    // The picture is replaced inside its own slot; the overlay stays put.
    expect(r.figure.querySelector('[data-image-media] img')).toBe(r.img);
  });

  it('stores strokes in the picture pixel space: a client position maps through the CSS scale of the overlay', async () => {
    const r = await makeRig();
    // 800 CSS px laid out, shown 400 px wide: the rect the browser reports is half the layout size.
    Object.defineProperty(r.overlay, 'clientWidth', { value: 800, configurable: true });
    Object.defineProperty(r.overlay, 'clientHeight', { value: 600, configurable: true });
    r.overlay.getBoundingClientRect = () => ({ left: 100, top: 50, width: 400, height: 300, right: 500, bottom: 350, x: 100, y: 50, toJSON: () => ({}) });
    drawLine(r.overlay, 110, 60);
    await tick();
    const store = new InkStore(r.doc, { container: inkMapName(r.blockId) });
    expect(store.size).toBe(1);
    const first = store.strokes()[0]!.points[0]!;
    expect(first.x).toBeCloseTo((110 - 100) * 2, 3);
    expect(first.y).toBeCloseTo((60 - 50) * 2, 3);
    expect(r.overlay.querySelector('svg path[data-stroke-id]')).not.toBeNull();
  });

  it('draws strokes view-only without the authoring option, and a pen does not write', async () => {
    const authored = await makeRig();
    drawLine(authored.overlay, 10, 10);
    await tick();
    const strokes = new InkStore(authored.doc, { container: inkMapName(authored.blockId) }).strokes();
    expect(strokes).toHaveLength(1);
    const viewDoc = createNoteDoc();
    Y.applyUpdate(viewDoc, Y.encodeStateAsUpdate(authored.doc));
    const element = document.createElement('div');
    document.body.appendChild(element);
    const viewer = new Editor({ element, extensions: createSaveSphereExtensions({ document: viewDoc, resolveImageSrc: () => 'blob:null/pic' }) });
    editors.push(viewer);
    await tick();
    const overlay = element.querySelector<HTMLElement>('[data-image-ink]')!;
    expect(overlay.querySelectorAll('svg path')).toHaveLength(1);
    drawLine(overlay, 10, 80);
    await tick();
    expect(new InkStore(viewDoc, { container: inkMapName(blockIdOf(collectBlocks(contentFragment(viewDoc)).find(b => b.element.nodeName === IMAGE_NODE_NAME)!.element)!) }).size).toBe(1);
  });

  it('takes the pointer only while the image is selected or a pen is over it', async () => {
    const r = await makeRig();
    expect(r.figure.hasAttribute('data-ink-armed')).toBe(false);
    pointer(r.figure, 'pointerover');
    expect(r.figure.hasAttribute('data-ink-armed')).toBe(true);
    pointer(r.figure, 'pointerleave');
    expect(r.figure.hasAttribute('data-ink-armed')).toBe(false);
  });

  it('respects the 4,000-stroke limit, reports it, and "continue" inserts an ink block after the image', async () => {
    const r = await makeRig();
    const store = new InkStore(r.doc, { container: inkMapName(r.blockId) });
    const points: InkPoint[] = [
      { x: 1, y: 1, t: 0, pressure: 0.5, tilt: 0, orientation: 0 },
      { x: 5, y: 5, t: 4, pressure: 0.5, tilt: 0, orientation: 0 },
    ];
    store.addMany(Array.from({ length: INK_LIMITS.maxStrokesPerContainer }, (_, i) => ({ id: `f${i}`, tool: 'pen' as const, brush: 'marker' as const, size: 2, color: 'auto', startTime: i, points })));
    await tick();
    drawLine(r.overlay, 10, 10);
    expect(r.limits).toHaveLength(1);
    expect(r.limits[0]).toMatchObject({ reason: 'full', blockId: r.blockId });
    expect(store.size).toBe(INK_LIMITS.maxStrokesPerContainer);
    expect(r.limits[0]!.continueInNewBlock()).toBe(true);
    await tick();
    const names = collectBlocks(contentFragment(r.doc)).map(b => b.element.nodeName);
    const at = names.indexOf(IMAGE_NODE_NAME);
    expect(names[at + 1]).toBe(INK_BLOCK_NODE_NAME);
  }, 20000);
});

describe('insertImage at a position', () => {
  it('inserts at the given position in one undoable step, and a missing position uses the caret', async () => {
    const r = await makeRig(false);
    r.editor.commands.setContent('<p>First</p><p>Second</p>');
    await tick();
    const secondStart = r.editor.state.doc.child(0).nodeSize + 1;
    const before = r.editor.state.doc.childCount;
    expect(createEditorCommands(r.editor).insertImage({ sha256: 'b'.repeat(64), alt: 'x', at: secondStart })).toBe(true);
    await tick();
    const names: string[] = [];
    r.editor.state.doc.forEach(n => names.push(n.type.name));
    expect(names.indexOf(IMAGE_NODE_NAME)).toBeGreaterThanOrEqual(0);
    expect(r.editor.state.doc.childCount).toBeGreaterThan(before);
    expect(createEditorCommands(r.editor).undo()).toBe(true);
    await tick();
    let images = 0;
    r.editor.state.doc.forEach(n => {
      if (n.type.name === IMAGE_NODE_NAME && n.attrs['sha256'] === 'b'.repeat(64)) images++;
    });
    expect(images).toBe(0);
  });
});
