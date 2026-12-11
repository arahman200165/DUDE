// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Editor } from '@tiptap/core';
import * as Y from 'yjs';
import { INK_BLOCK_NODE_NAME, blockIdOf, collectBlocks, contentFragment, createNoteDoc, currentStrokeHash, inkMapName, writeRecord } from '@dude-devtools/savesphere-doc';
import { INK_LIMITS, InkStore, type InkPoint } from '@dude-devtools/savesphere-ink';
import { createEditorCommands } from './commands.js';
import { createSaveSphereExtensions } from './extensions.js';
import { InkAuthoringRegistry, InkToolState, type InkLimitEvent } from './ink-authoring/index.js';

const editors: Editor[] = [];
const tick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

function fakeContext(): Record<string, unknown> {
  const ctx: Record<string, unknown> = { fillStyle: '', strokeStyle: '', globalAlpha: 1, lineWidth: 1 };
  for (const m of ['save', 'restore', 'beginPath', 'moveTo', 'lineTo', 'closePath', 'fill', 'transform', 'clearRect', 'setTransform', 'setLineDash', 'stroke']) ctx[m] = () => undefined;
  return ctx;
}

function pointer(target: EventTarget, type: string, o: { x?: number; y?: number; t?: number; buttons?: number; pointerType?: string } = {}): Event {
  const e = new Event(type, { bubbles: true, cancelable: true });
  const props: Record<string, unknown> = {
    pointerId: 1,
    pointerType: o.pointerType ?? 'pen',
    clientX: o.x ?? 0,
    clientY: o.y ?? 0,
    pressure: 0.5,
    tiltX: 0,
    tiltY: 0,
    buttons: o.buttons ?? 0,
    button: 0,
    isPrimary: true,
    timeStamp: o.t ?? 0,
    relatedTarget: null,
  };
  for (const [k, v] of Object.entries(props)) Object.defineProperty(e, k, { value: v, configurable: true });
  target.dispatchEvent(e);
  return e;
}

interface Rig {
  editor: Editor;
  doc: Y.Doc;
  dom: HTMLElement;
  blockId: string;
  tools: InkToolState;
  registry: InkAuthoringRegistry;
  limits: Array<InkLimitEvent & { blockId: string; continueInNewBlock: () => boolean }>;
}

async function makeRig(authoring: 'pointer' | 'off' = 'pointer'): Promise<Rig> {
  const doc = createNoteDoc();
  const tools = new InkToolState();
  const registry = new InkAuthoringRegistry();
  const limits: Rig['limits'] = [];
  const element = document.createElement('div');
  document.body.appendChild(element);
  let n = 0;
  const editor = new Editor({
    element,
    extensions: createSaveSphereExtensions({
      document: doc,
      inkAuthoring: { authoring, toolState: tools, registry, newId: () => `s${++n}`, onLimit: e => limits.push(e) },
    }),
  });
  editors.push(editor);
  editor.commands.setContent('<p>Intro</p>');
  await tick();
  expect(createEditorCommands(editor).insertInkBlock()).toBe(true);
  await tick();
  const block = collectBlocks(contentFragment(doc)).find(b => b.element.nodeName === INK_BLOCK_NODE_NAME)!;
  const dom = element.querySelector<HTMLElement>('[data-ink-block]')!;
  Object.defineProperty(dom, 'clientHeight', { value: 240, configurable: true });
  return { editor, doc, dom, blockId: blockIdOf(block.element)!, tools, registry, limits };
}

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((() => fakeContext()) as never);
});

afterEach(() => {
  while (editors.length) editors.pop()!.destroy();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

const drawLine = (dom: HTMLElement, y: number): void => {
  pointer(dom, 'pointerover', { x: 10, y });
  pointer(dom, 'pointerdown', { x: 10, y, t: 100, buttons: 1 });
  for (let i = 1; i <= 8; i++) pointer(dom, 'pointermove', { x: 10 + i * 12, y: y + (i % 2), t: 100 + i * 8, buttons: 1 });
  pointer(dom, 'pointerup', { x: 106, y: y + 0, t: 180 });
};

describe('inkBlock authoring', () => {
  it('writes a pen stroke into ink:<blockId>, draws it dry with its stroke ID, and takes touch-action none once a pen is seen', async () => {
    const r = await makeRig();
    expect(r.dom.getAttribute('data-ink-tool')).toBe('pen');
    drawLine(r.dom, 50);
    await tick();
    const store = new InkStore(r.doc, { container: inkMapName(r.blockId) });
    expect(store.size).toBe(1);
    const id = store.ids()[0]!;
    expect(r.dom.querySelector(`svg path[data-stroke-id="${id}"]`)).not.toBeNull();
    expect(r.dom.getAttribute('data-touch-action')).toBe('none');
    expect(r.dom.getAttribute('data-ink-drawing')).toBe('');
    expect(r.tools.get().penDetected).toBe(true);
    expect(r.dom.querySelector('canvas.dude-ink-wet')).not.toBeNull();
  });

  it('is view-only without the authoring option, and pen drawing is native with authoring off', async () => {
    const doc = createNoteDoc();
    const element = document.createElement('div');
    document.body.appendChild(element);
    const editor = new Editor({ element, extensions: createSaveSphereExtensions({ document: doc }) });
    editors.push(editor);
    editor.commands.setContent('<p>x</p>');
    await tick();
    createEditorCommands(editor).insertInkBlock();
    await tick();
    const dom = element.querySelector<HTMLElement>('[data-ink-block]')!;
    drawLine(dom, 50);
    expect(dom.querySelector('canvas')).toBeNull();
    expect(dom.hasAttribute('data-ink-tool')).toBe(false);

    const off = await makeRig('off');
    drawLine(off.dom, 50);
    await tick();
    expect(new InkStore(off.doc, { container: inkMapName(off.blockId) }).size).toBe(0);
    expect(off.dom.getAttribute('data-touch-action')).toBeNull();
  });

  it('grows the block downward by setting the node height when writing near the bottom edge', async () => {
    const r = await makeRig();
    pointer(r.dom, 'pointerdown', { x: 10, y: 150, t: 100, buttons: 1 });
    pointer(r.dom, 'pointermove', { x: 30, y: 220, t: 120, buttons: 1 });
    pointer(r.dom, 'pointerup', { x: 30, y: 220, t: 140 });
    await tick();
    const block = collectBlocks(contentFragment(r.doc)).find(b => b.element.nodeName === INK_BLOCK_NODE_NAME)!;
    expect(Number(block.element.getAttribute('height'))).toBeGreaterThanOrEqual(240 + 100);
  });

  it('stops at the stroke limit, reports it, and "continue in a new ink block" inserts a block after this one', async () => {
    const r = await makeRig();
    const store = new InkStore(r.doc, { container: inkMapName(r.blockId) });
    const points: InkPoint[] = [
      { x: 1, y: 1, t: 0, pressure: 0.5, tilt: 0, orientation: 0 },
      { x: 5, y: 5, t: 4, pressure: 0.5, tilt: 0, orientation: 0 },
    ];
    store.addMany(Array.from({ length: INK_LIMITS.maxStrokesPerContainer }, (_, i) => ({ id: `f${i}`, tool: 'pen' as const, brush: 'marker' as const, size: 2, color: 'auto', startTime: i, points })));
    await tick();
    drawLine(r.dom, 50);
    expect(r.limits).toHaveLength(1);
    expect(r.limits[0]).toMatchObject({ reason: 'full', blockId: r.blockId });
    expect(store.size).toBe(INK_LIMITS.maxStrokesPerContainer);
    expect(r.limits[0]!.continueInNewBlock()).toBe(true);
    await tick();
    const blocks = collectBlocks(contentFragment(r.doc)).filter(b => b.element.nodeName === INK_BLOCK_NODE_NAME);
    expect(blocks).toHaveLength(2);
    expect(blockIdOf(blocks[1]!.element)).not.toBe(r.blockId);
  }, 20000);

  it('converts the lasso selection to text in the editor: paragraph after the block, strokes gone, one undo step of the ink history', async () => {
    const r = await makeRig();
    drawLine(r.dom, 40);
    drawLine(r.dom, 90);
    await tick();
    const store = new InkStore(r.doc, { container: inkMapName(r.blockId) });
    const [a, b] = store.ids() as [string, string];
    const controller = r.registry.find(r.blockId)!;
    r.registry.setActive(controller);
    controller.select([a]);
    // Nothing is recognized yet: unavailable, and nothing is written.
    expect(r.registry.convertToTextPlan('ready')).toMatchObject({ available: false, reason: 'not-recognized', waitable: true });
    expect(r.registry.convertSelectionToText('ready')).toMatchObject({ ok: false });
    expect(store.size).toBe(2);

    expect(writeRecord(r.doc, r.blockId, { lines: [{ text: 'first line', strokeIds: [a] }, { text: 'second', strokeIds: [b] }], engine: 't', engineVersion: '1', language: 'en', strokeHash: currentStrokeHash(r.doc, r.blockId), recognizedAt: 1, source: 'device' })).toBe('written');
    expect(r.registry.convertToTextPlan('ready')).toMatchObject({ available: true, text: 'first line' });
    const result = r.registry.convertSelectionToText('ready');
    expect(result).toMatchObject({ ok: true, text: 'first line', deleted: 1 });
    await tick();
    const types = (): string[] => (r.editor.getJSON().content ?? []).map(n => n.type ?? '');
    expect(types()).toEqual(['paragraph', INK_BLOCK_NODE_NAME, 'paragraph', 'paragraph']);
    expect(JSON.stringify(r.editor.getJSON().content![2])).toContain('first line');
    expect(r.editor.getJSON().content![2]!.attrs?.blockId).toBe((result as { paragraphId: string }).paragraphId);
    expect(store.size).toBe(1);
    expect(r.registry.state().selectionCount).toBe(0);

    expect(r.registry.undo()).toBe(true);
    await tick();
    expect(types()).toEqual(['paragraph', INK_BLOCK_NODE_NAME, 'paragraph']);
    expect(store.size).toBe(2);
    expect(r.registry.redo()).toBe(true);
    await tick();
    expect(types()).toEqual(['paragraph', INK_BLOCK_NODE_NAME, 'paragraph', 'paragraph']);
    expect(store.size).toBe(1);
  });

  it('preventDefaults the pen pointerdown inside the editor, so ProseMirror does not select the atom', async () => {
    const r = await makeRig();
    pointer(r.dom, 'pointerover', { x: 5, y: 5 });
    const down = pointer(r.dom, 'pointerdown', { x: 5, y: 5, t: 10, buttons: 1 });
    expect(down.defaultPrevented).toBe(true);
    pointer(r.dom, 'pointerup', { x: 5, y: 5, t: 20 });
  });
});
