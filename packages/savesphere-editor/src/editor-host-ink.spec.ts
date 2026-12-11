// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { INK_BLOCK_NODE_NAME, INK_PAPERS, inkMapName } from '@dude-devtools/savesphere-doc';
import { InkStore, packStrokeData, type InkPoint } from '@dude-devtools/savesphere-ink';
import {
  BRIDGE_INK_BRUSHES,
  BRIDGE_INK_COMMANDS,
  BRIDGE_INK_PAPERS,
  BRIDGE_INK_TOOLS,
  BRIDGE_PROTOCOL_VERSION,
  bytesToBase64,
  parseToNative,
  type ToEditorMessage,
  type ToNativeMessage,
} from './bridge.js';
import { createEditorHost, type EditorHost } from './editor-host.js';
import { BRUSH_FAMILIES } from '@dude-devtools/savesphere-ink';

const frame = (message: ToEditorMessage): string => JSON.stringify({ v: BRIDGE_PROTOCOL_VERSION, ...message });

let element: HTMLElement;
let posted: ToNativeMessage[];
let host: EditorHost;
let rafQueue: Array<() => void>;

const ofType = <T extends ToNativeMessage['type']>(type: T): Array<Extract<ToNativeMessage, { type: T }>> => posted.filter((m): m is Extract<ToNativeMessage, { type: T }> => m.type === type);
const nextFrame = (): void => {
  const run = rafQueue;
  rafQueue = [];
  for (const cb of run) cb();
};
const tick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

function columns(overrides: Partial<Extract<ToEditorMessage, { type: 'ink-stroke-columns' }>> = {}): ToEditorMessage {
  const target = overrides.blockId ?? (host.editor() ? blockId() : 'none');
  const count = 12;
  const col = (f: (i: number) => number): number[] => Array.from({ length: count }, (_, i) => f(i));
  return {
    type: 'ink-stroke-columns', blockId: target, strokeId: 'stroke-1', tool: 'pen', brush: 'pressure-pen', size: 2.4, startTime: 1_765_000_000_000, count,
    x: col(i => 10 + i * 6), y: col(i => 40 + Math.sin(i / 2) * 8), t: col(i => i * 8), pressure: col(() => 0.5), tilt: col(() => 0.3), orientation: col(() => 1),
    ...overrides,
  } as ToEditorMessage;
}

function blockId(): string {
  let id = '';
  host.editor()!.state.doc.descendants(node => {
    if (node.type.name === INK_BLOCK_NODE_NAME) id = node.attrs.blockId as string;
    return true;
  });
  return id;
}

function strokesOf(id: string): number {
  // The host's document is private: read it through the editor's collaboration binding.
  const doc = (host.editor() as unknown as { extensionManager: { extensions: Array<{ name: string; options: { document?: Y.Doc } }> } }).extensionManager.extensions.find(e => e.name === 'collaboration')!.options.document!;
  return new InkStore(doc, { container: inkMapName(id) }).ids().length;
}

async function openWithInkBlock(readOnly = false): Promise<void> {
  host.receive(frame({ type: 'init', itemId: 'item-1', readOnly, stateBase64: '' }));
  if (!readOnly) {
    host.receive(frame({ type: 'ink-command', command: 'insert-block' }));
    await tick();
  }
}

beforeEach(() => {
  document.body.innerHTML = '';
  element = document.createElement('div');
  document.body.appendChild(element);
  posted = [];
  rafQueue = [];
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => rafQueue.push(cb));
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((() => null) as never);
  host = createEditorHost({
    element,
    post: raw => {
      const parsed = parseToNative(raw);
      if (parsed.ok) posted.push(parsed.message);
      else throw new Error(`the host posted a frame native refuses: ${parsed.detail}`);
    },
    flushDelayMs: 1,
  });
});

afterEach(() => {
  host.destroy();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

describe('the bridge enums stay equal to the packages they mirror', () => {
  it('tools, brushes and papers', () => {
    expect([...BRIDGE_INK_PAPERS]).toEqual([...INK_PAPERS]);
    expect([...BRIDGE_INK_BRUSHES]).toEqual([...BRUSH_FAMILIES]);
    expect(BRIDGE_INK_TOOLS).toContain('lasso');
    expect(BRIDGE_INK_COMMANDS).toContain('insert-block');
  });
});

describe('ink-stroke-columns', () => {
  it('packs the columns, commits the stroke and acknowledges after two animation frames', async () => {
    await openWithInkBlock();
    const id = blockId();
    host.receive(frame(columns()));
    expect(strokesOf(id)).toBe(1);
    nextFrame();
    expect(ofType('ink-ack')).toEqual([]);
    nextFrame();
    expect(ofType('ink-ack')).toEqual([{ type: 'ink-ack', blockId: id, strokeId: 'stroke-1' }]);
    expect(ofType('ink-cancel')).toEqual([]);
  });

  it('commits exactly what the equivalent ink-stroke commits (the same bytes in the store)', async () => {
    await openWithInkBlock();
    const id = blockId();
    const points: InkPoint[] = Array.from({ length: 12 }, (_, i) => ({ x: 10 + i * 6, y: 40 + Math.sin(i / 2) * 8, t: i * 8, pressure: 0.5, tilt: 0.3, orientation: 1 }));
    const bytes = packStrokeData({ tool: 'pen', brush: 'pressure-pen', size: 2.4, startTime: 1_765_000_000_000, points });
    host.receive(frame(columns({ strokeId: 'from-columns', color: '#112233' })));
    host.receive(frame({ type: 'ink-stroke', blockId: id, strokeId: 'from-bytes', dataBase64: bytesToBase64(bytes), color: '#112233' }));
    const doc = (host.editor() as unknown as { extensionManager: { extensions: Array<{ name: string; options: { document?: Y.Doc } }> } }).extensionManager.extensions.find(e => e.name === 'collaboration')!.options.document!;
    const store = new InkStore(doc, { container: inkMapName(id) });
    const a = store.get('from-columns')!;
    const b = store.get('from-bytes')!;
    expect({ ...a, id: '' }).toEqual({ ...b, id: '' });
    nextFrame();
    nextFrame();
    expect(ofType('ink-ack').map(m => m.strokeId).sort()).toEqual(['from-bytes', 'from-columns']);
  });

  it('keeps `auto` ink as auto and an explicit colour as stored', async () => {
    await openWithInkBlock();
    const id = blockId();
    host.receive(frame(columns({ strokeId: 'auto-stroke' })));
    host.receive(frame(columns({ strokeId: 'red-stroke', color: '#d32f2f' })));
    const doc = (host.editor() as unknown as { extensionManager: { extensions: Array<{ name: string; options: { document?: Y.Doc } }> } }).extensionManager.extensions.find(e => e.name === 'collaboration')!.options.document!;
    const store = new InkStore(doc, { container: inkMapName(id) });
    expect(store.get('auto-stroke')!.color).toBe('auto');
    expect(store.get('red-stroke')!.color).toBe('#d32f2f');
  });

  it('cancels with a reason instead of acknowledging: unknown block and a read-only note', async () => {
    await openWithInkBlock();
    host.receive(frame(columns({ blockId: 'no-such-block', strokeId: 'a' })));
    host.receive(frame({ type: 'set-read-only', readOnly: true }));
    host.receive(frame(columns({ strokeId: 'c' })));
    nextFrame();
    nextFrame();
    expect(ofType('ink-ack')).toEqual([]);
    expect(ofType('ink-cancel').map(m => [m.strokeId, m.reason])).toEqual([['a', 'missing-block'], ['c', 'read-only']]);
    expect(strokesOf(blockId())).toBe(0);
  });

  it('cancels a stroke before any note is open', () => {
    host.receive(frame({ ...(columns({ blockId: 'x', strokeId: 'early' }) as object), type: 'ink-stroke-columns' } as ToEditorMessage));
    expect(ofType('ink-cancel').map(m => m.reason)).toEqual(['read-only']);
  });

  it('makes the committed stroke one undo step, and undo removes it', async () => {
    await openWithInkBlock();
    const id = blockId();
    host.receive(frame(columns({ strokeId: 's1' })));
    host.receive(frame(columns({ strokeId: 's2' })));
    expect(strokesOf(id)).toBe(2);
    // Each stroke is its own step: one undo takes only the last, redo brings it back.
    host.receive(frame({ type: 'ink-command', command: 'undo' }));
    expect(strokesOf(id)).toBe(1);
    host.receive(frame({ type: 'ink-command', command: 'undo' }));
    expect(strokesOf(id)).toBe(0);
    host.receive(frame({ type: 'ink-command', command: 'redo' }));
    expect(strokesOf(id)).toBe(1);
  });
});

describe('ink-rect reporting', () => {
  it('reports nothing until the palette turns ink on, then the rect of the ink block, and hides it when ink goes off', async () => {
    await openWithInkBlock();
    const dom = element.querySelector<HTMLElement>('[data-ink-block]')!;
    Object.defineProperty(dom, 'clientWidth', { value: 300, configurable: true });
    Object.defineProperty(dom, 'clientHeight', { value: 240, configurable: true });
    dom.getBoundingClientRect = () => ({ left: 8, top: 100, width: 300, height: 240, right: 308, bottom: 340, x: 8, y: 100, toJSON: () => ({}) }) as DOMRect;
    host.receive(frame({ type: 'ink-tool', active: false, tool: 'pen', brush: 'pressure-pen', size: 2.4, color: 'auto' }));
    nextFrame();
    expect(ofType('ink-rect')).toEqual([]);
    host.receive(frame({ type: 'ink-tool', active: true, tool: 'pen', brush: 'pressure-pen', size: 2.4, color: 'auto' }));
    nextFrame();
    expect(ofType('ink-rect')).toHaveLength(1);
    expect(ofType('ink-rect')[0]).toMatchObject({ blockId: blockId(), visible: true, x: 8, y: 100, width: 300, height: 240 });
    host.receive(frame({ type: 'ink-tool', active: false, tool: 'pen', brush: 'pressure-pen', size: 2.4, color: 'auto' }));
    nextFrame();
    expect(ofType('ink-rect').at(-1)).toMatchObject({ visible: false });
  });

  it('hides the rect when the note goes read-only', async () => {
    await openWithInkBlock();
    const dom = element.querySelector<HTMLElement>('[data-ink-block]')!;
    Object.defineProperty(dom, 'clientWidth', { value: 300, configurable: true });
    Object.defineProperty(dom, 'clientHeight', { value: 240, configurable: true });
    dom.getBoundingClientRect = () => ({ left: 8, top: 100, width: 300, height: 240, right: 308, bottom: 340, x: 8, y: 100, toJSON: () => ({}) }) as DOMRect;
    host.receive(frame({ type: 'ink-tool', active: true, tool: 'pen', brush: 'marker', size: 3, color: '#112233' }));
    nextFrame();
    host.receive(frame({ type: 'set-read-only', readOnly: true }));
    nextFrame();
    expect(ofType('ink-rect').map(m => m.visible)).toEqual([true, false]);
  });
});

describe('ink-tool feeds the editor tool state', () => {
  it('keeps the last tool message and marks ink blocks drawing-capable only while ink is on (eraser and lasso take touch-action: none)', async () => {
    await openWithInkBlock();
    const dom = element.querySelector<HTMLElement>('[data-ink-block]')!;
    expect(dom.getAttribute('data-ink-tool')).toBe('pen');
    expect(dom.style.getPropertyValue('touch-action')).toBe('');
    host.receive(frame({ type: 'ink-tool', active: true, tool: 'eraser', brush: 'pressure-pen', size: 2.4, color: 'auto' }));
    expect(host.inkTool()).toMatchObject({ tool: 'eraser', active: true });
    expect(dom.getAttribute('data-ink-tool')).toBe('eraser');
    expect(dom.style.getPropertyValue('touch-action')).toBe('none');
    host.receive(frame({ type: 'ink-tool', active: true, tool: 'pen', brush: 'pressure-pen', size: 2.4, color: 'auto' }));
    // The pen is native on Android: the WebView never takes the touch for it.
    expect(dom.style.getPropertyValue('touch-action')).toBe('');
    host.receive(frame({ type: 'ink-tool', active: false, tool: 'lasso', brush: 'pressure-pen', size: 2.4, color: 'auto' }));
    expect(dom.style.getPropertyValue('touch-action')).toBe('');
  });
});

describe('ink-pointer (the stylus side button eraser)', () => {
  it('erases the strokes the forwarded samples cross, and ignores a stray move or an unknown block', async () => {
    await openWithInkBlock();
    const id = blockId();
    host.receive(frame(columns({ strokeId: 'near' })));
    host.receive(frame(columns({ strokeId: 'far', y: Array.from({ length: 12 }, (_, i) => 200 + Math.sin(i / 2) * 8) })));
    expect(strokesOf(id)).toBe(2);
    host.receive(frame({ type: 'ink-pointer', blockId: id, phase: 'move', x: [10], y: [40] }));
    host.receive(frame({ type: 'ink-pointer', blockId: 'other', phase: 'down', x: [10], y: [40] }));
    expect(strokesOf(id)).toBe(2);
    host.receive(frame({ type: 'ink-pointer', blockId: id, phase: 'down', x: [10], y: [40] }));
    host.receive(frame({ type: 'ink-pointer', blockId: id, phase: 'move', x: [30, 50], y: [44, 40] }));
    host.receive(frame({ type: 'ink-pointer', blockId: id, phase: 'up', x: [60], y: [40] }));
    expect(strokesOf(id)).toBe(1);
    // One undo step for the whole gesture.
    host.receive(frame({ type: 'ink-command', command: 'undo' }));
    expect(strokesOf(id)).toBe(2);
  });

  it('a cancelled gesture still keeps what it already erased as one step, and a read-only note erases nothing', async () => {
    await openWithInkBlock();
    const id = blockId();
    host.receive(frame(columns({ strokeId: 'near' })));
    host.receive(frame({ type: 'set-read-only', readOnly: true }));
    host.receive(frame({ type: 'ink-pointer', blockId: id, phase: 'down', x: [10], y: [40] }));
    host.receive(frame({ type: 'ink-pointer', blockId: id, phase: 'up', x: [30], y: [44] }));
    expect(strokesOf(id)).toBe(1);
  });
});

describe('ink-command', () => {
  it('inserts an ink block, sets its paper and ignores commands in a read-only note', async () => {
    host.receive(frame({ type: 'init', itemId: 'item-1', readOnly: false, stateBase64: '' }));
    host.receive(frame({ type: 'ink-command', command: 'insert-block' }));
    await tick();
    const id = blockId();
    expect(id).not.toBe('');
    host.receive(frame({ type: 'ink-command', command: 'set-paper', paper: 'grid' }));
    await tick();
    expect(element.querySelector('[data-ink-block]')!.getAttribute('data-paper')).toBe('grid');
    host.receive(frame({ type: 'set-read-only', readOnly: true }));
    host.receive(frame({ type: 'ink-command', command: 'insert-block' }));
    host.receive(frame({ type: 'ink-command', command: 'set-paper', paper: 'dotted' }));
    await tick();
    expect(element.querySelectorAll('[data-ink-block]')).toHaveLength(1);
    expect(element.querySelector('[data-ink-block]')!.getAttribute('data-paper')).toBe('grid');
  });

  it('falls back to the text history when the active ink block has nothing to undo', async () => {
    host.receive(frame({ type: 'init', itemId: 'item-1', readOnly: false, stateBase64: '' }));
    host.editor()!.commands.setContent('<p>one</p>');
    await tick();
    host.editor()!.commands.insertContentAt(host.editor()!.state.doc.content.size - 1, ' two');
    await tick();
    host.receive(frame({ type: 'ink-command', command: 'undo' }));
    await tick();
    expect(host.editor()!.getText()).not.toBe('one two');
    host.receive(frame({ type: 'ink-command', command: 'redo' }));
    await tick();
    expect(host.editor()!.getText()).toBe('one two');
  });
});
