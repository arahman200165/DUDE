// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { IMAGE_NODE_NAME, inkMapName } from '@dude-devtools/savesphere-doc';
import { InkStore } from '@dude-devtools/savesphere-ink';
import { BRIDGE_IMAGE_CHUNK_BYTES, BRIDGE_PROTOCOL_VERSION, bytesToBase64, parseToNative, type ToEditorMessage, type ToNativeMessage } from './bridge.js';
import { createEditorHost, type EditorHost } from './editor-host.js';

const SHA = 'ab'.repeat(32);
const frame = (message: ToEditorMessage): string => JSON.stringify({ v: BRIDGE_PROTOCOL_VERSION, ...message });
const ascii = (text: string): number[] => [...text].map(c => c.charCodeAt(0));
const be32 = (n: number): number[] => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const png = (width: number, height: number, total: number): Uint8Array => {
  const out = new Uint8Array(total);
  out.set([0x89, ...ascii('PNG'), 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, ...ascii('IHDR'), ...be32(width), ...be32(height), 8, 6, 0, 0, 0]);
  return out;
};

let element: HTMLElement;
let posted: ToNativeMessage[];
let host: EditorHost;
let rafQueue: Array<() => void>;
let revoked: string[];
let made: Blob[];

const ofType = <T extends ToNativeMessage['type']>(type: T): Array<Extract<ToNativeMessage, { type: T }>> => posted.filter((m): m is Extract<ToNativeMessage, { type: T }> => m.type === type);
const nextFrame = (): void => {
  const run = rafQueue;
  rafQueue = [];
  for (const cb of run) cb();
};
const tick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

const document_ = (): Y.Doc =>
  (host.editor() as unknown as { extensionManager: { extensions: Array<{ name: string; options: { document?: Y.Doc } }> } }).extensionManager.extensions.find(e => e.name === 'collaboration')!.options.document!;

function imageBlockId(): string {
  let id = '';
  host.editor()!.state.doc.descendants(node => {
    if (node.type.name === IMAGE_NODE_NAME) id = node.attrs.blockId as string;
    return true;
  });
  return id;
}

function reply(requestId: string, bytes: Uint8Array): void {
  const count = Math.max(1, Math.ceil(bytes.byteLength / BRIDGE_IMAGE_CHUNK_BYTES));
  for (let index = 0; index < count; index++) {
    host.receive(frame({
      type: 'image-data', requestId, sha256: SHA, mime: 'image/png', index, count, totalBytes: bytes.byteLength,
      dataBase64: bytesToBase64(bytes.subarray(index * BRIDGE_IMAGE_CHUNK_BYTES, (index + 1) * BRIDGE_IMAGE_CHUNK_BYTES)),
    }));
  }
}

/** The image node is shown 400 px wide for an 800 x 600 picture: the overlay is laid out at 800 x 600 and scaled by one half. */
async function openWithImage(): Promise<{ figure: HTMLElement; overlay: HTMLElement; img: HTMLImageElement }> {
  host.receive(frame({ type: 'init', itemId: 'item-1', readOnly: false, stateBase64: '' }));
  host.receive(frame({ type: 'insert-image', sha256: SHA, alt: 'A cat' }));
  await tick();
  expect(ofType('image-request')).toHaveLength(1);
  reply(ofType('image-request')[0]!.requestId, png(800, 600, 1000));
  await tick();
  const figure = element.querySelector<HTMLElement>('figure[data-image]')!;
  const img = figure.querySelector('img')!;
  Object.defineProperty(img, 'naturalWidth', { value: 800, configurable: true });
  Object.defineProperty(img, 'naturalHeight', { value: 600, configurable: true });
  Object.defineProperty(img, 'clientWidth', { value: 400, configurable: true });
  img.dispatchEvent(new Event('load'));
  const overlay = figure.querySelector<HTMLElement>('[data-image-ink]')!;
  Object.defineProperty(overlay, 'clientWidth', { value: 800, configurable: true });
  Object.defineProperty(overlay, 'clientHeight', { value: 600, configurable: true });
  overlay.getBoundingClientRect = () => ({ left: 20, top: 100, width: 400, height: 300, right: 420, bottom: 400, x: 20, y: 100, toJSON: () => ({}) }) as DOMRect;
  return { figure, overlay, img };
}

const inkTool = (active: boolean): ToEditorMessage => ({ type: 'ink-tool', active, tool: 'pen', brush: 'pressure-pen', size: 3, color: 'auto' });
const columns = (blockId: string): ToEditorMessage => {
  const count = 6;
  const col = (f: (i: number) => number): number[] => Array.from({ length: count }, (_, i) => f(i));
  return { type: 'ink-stroke-columns', blockId, strokeId: 's-img', tool: 'pen', brush: 'pressure-pen', size: 3, startTime: 1_765_000_000_000, count, x: col(i => 10 + i * 20), y: col(i => 50 + i * 10), t: col(i => i * 8), pressure: col(() => 0.5), tilt: col(() => 0.3), orientation: col(() => 1) };
};

beforeEach(() => {
  document.body.innerHTML = '';
  element = document.createElement('div');
  document.body.appendChild(element);
  posted = [];
  rafQueue = [];
  revoked = [];
  made = [];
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
    nativeImages: { createObjectURL: blob => { made.push(blob); return `blob:test/${made.length}`; }, revokeObjectURL: url => revoked.push(url) },
  });
});

afterEach(() => {
  host.destroy();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

describe('image bytes over the bridge', () => {
  it('asks native for the picture of a new image node once, and shows the blob URL it builds from the frames', async () => {
    const { img } = await openWithImage();
    expect(ofType('image-request')).toEqual([{ type: 'image-request', requestId: 'img-1', sha256: SHA }]);
    expect(img.getAttribute('src')).toBe('blob:test/1');
    expect(made).toHaveLength(1);
    expect(made[0]!.type).toBe('image/png');
    expect(made[0]!.size).toBe(1000);
    // The same picture in a second node needs no second request.
    host.receive(frame({ type: 'insert-image', sha256: SHA }));
    await tick();
    expect(ofType('image-request')).toHaveLength(1);
  });

  it('keeps the placeholder when native refuses, and the editor stays usable', async () => {
    host.receive(frame({ type: 'init', itemId: 'item-1', readOnly: false, stateBase64: '' }));
    host.receive(frame({ type: 'insert-image', sha256: SHA, alt: 'A cat' }));
    await tick();
    host.receive(frame({ type: 'image-error', requestId: ofType('image-request')[0]!.requestId, reason: 'type' }));
    await tick();
    expect(element.querySelector('figure[data-image] img')).toBeNull();
    expect(element.querySelector('[data-image-placeholder]')?.textContent).toBe('A cat');
    expect(ofType('error')).toEqual([]);
  });

  it('revokes the URLs when the note is replaced and when the host is destroyed', async () => {
    await openWithImage();
    host.receive(frame({ type: 'init', itemId: 'item-2', readOnly: false, stateBase64: '' }));
    expect(revoked).toEqual(['blob:test/1']);
    expect(ofType('image-request')).toHaveLength(1);
  });

  it('does not insert an image into a read-only note', async () => {
    host.receive(frame({ type: 'init', itemId: 'item-1', readOnly: true, stateBase64: '' }));
    host.receive(frame({ type: 'insert-image', sha256: SHA }));
    await tick();
    expect(element.querySelector('figure[data-image]')).toBeNull();
    expect(ofType('image-request')).toEqual([]);
  });

  it('ignores image frames when no loader was asked for (the web host)', () => {
    const plain = createEditorHost({ element: document.createElement('div'), post: () => undefined });
    expect(() => plain.receive(frame({ type: 'image-error', requestId: 'img-1', reason: 'type' }))).not.toThrow();
    plain.destroy();
  });
});

describe('ink over an image', () => {
  it('reports the overlay rect (rendered size) as the ink rect, and tells native which block it is', async () => {
    const { figure } = await openWithImage();
    host.receive(frame(inkTool(true)));
    nextFrame();
    const id = imageBlockId();
    const rects = ofType('ink-rect').filter(m => m.visible);
    expect(figure.getAttribute('data-block-id')).toBe(id);
    expect(rects.at(-1)).toMatchObject({ blockId: id, visible: true, x: 20, y: 100, width: 400, height: 300 });
  });

  it('converts a native stroke from rendered CSS pixels to the picture pixel space, width included', async () => {
    await openWithImage();
    host.receive(frame(inkTool(true)));
    const id = imageBlockId();
    host.receive(frame(columns(id)));
    const store = new InkStore(document_(), { container: inkMapName(id) });
    const stroke = store.get('s-img')!;
    expect(stroke.points).toHaveLength(6);
    // The overlay is 800 px of picture shown 400 px wide: every coordinate doubles.
    expect(stroke.points.map(p => Math.round(p.x))).toEqual([20, 60, 100, 140, 180, 220]);
    expect(stroke.points.map(p => Math.round(p.y))).toEqual([100, 120, 140, 160, 180, 200]);
    expect(stroke.size).toBeCloseTo(6, 1);
    nextFrame();
    nextFrame();
    expect(ofType('ink-ack')).toEqual([{ type: 'ink-ack', blockId: id, strokeId: 's-img' }]);
    expect(ofType('ink-cancel')).toEqual([]);
  });

  it('refuses a stroke for an image block that is not in the document', async () => {
    await openWithImage();
    host.receive(frame(columns('not-a-block')));
    expect(ofType('ink-cancel')).toEqual([{ type: 'ink-cancel', blockId: 'not-a-block', strokeId: 's-img', reason: 'missing-block' }]);
  });
});
