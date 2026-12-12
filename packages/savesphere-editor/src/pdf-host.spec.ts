// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { AnnotationLayer } from '@dude-devtools/savesphere-pdf/annotations';
import type { PdfJsModule, PdfViewer, PdfViewerEvents, PdfViewerOptions } from '@dude-devtools/savesphere-pdf/viewer';
import { PDF_BLOB_URL, PDF_BRIDGE_PROTOCOL_VERSION, bytesToBase64, encodeToPdf, parseToHost, type ToHostMessage, type ToPdfMessage } from './bridge.js';
import { createPdfHost, readyFrame, type PdfHost } from './pdf-host.js';

const SHA = 'b'.repeat(64);
const DOC_ID = `pdf-annotations:att-1:${SHA}`;

type Listener = (payload: never) => void;

/** The part of `PdfViewer` the host and the tools use, with an event emitter and call records. */
class FakeViewer {
  readonly calls: Array<[string, ...unknown[]]> = [];
  readonly scrollElement: HTMLElement;
  private readonly listeners = new Map<string, Set<Listener>>();
  currentPage = 0;
  loaded: unknown = null;
  destroyed = false;
  outline: Array<{ id: string; title: string; level: number; pageIndex: number | null; children: unknown[] }> = [];
  constructor(readonly options: PdfViewerOptions) {
    this.scrollElement = options.container.ownerDocument.createElement('div');
    options.container.appendChild(this.scrollElement);
  }
  on<E extends keyof PdfViewerEvents>(event: E, listener: (payload: PdfViewerEvents[E]) => void): () => void {
    let set = this.listeners.get(event);
    if (!set) this.listeners.set(event, (set = new Set()));
    set.add(listener as Listener);
    return () => set!.delete(listener as Listener);
  }
  emit<E extends keyof PdfViewerEvents>(event: E, payload: PdfViewerEvents[E]): void {
    for (const l of [...(this.listeners.get(event) ?? [])]) (l as (p: PdfViewerEvents[E]) => void)(payload);
  }
  async load(source: unknown): Promise<void> { this.loaded = source; this.calls.push(['load']); }
  async getOutline() { return this.outline; }
  scrollToPage(i: number) { this.calls.push(['scrollToPage', i]); }
  zoomIn() { this.calls.push(['zoomIn']); }
  zoomOut() { this.calls.push(['zoomOut']); }
  fitWidth() { this.calls.push(['fitWidth']); }
  fitPage() { this.calls.push(['fitPage']); }
  setZoom(f: number) { this.calls.push(['setZoom', f]); }
  rotateBy(d: number) { this.calls.push(['rotateBy', d]); }
  find(q: string) { this.calls.push(['find', q]); }
  findNext() { this.calls.push(['findNext']); }
  findPrevious() { this.calls.push(['findPrevious']); }
  findClear() { this.calls.push(['findClear']); }
  getRenderedPages() { return []; }
  getPageTransform() { return null; }
  getPageGeometry() { return null; }
  getPageElement() { return null; }
  selectionToAnchors() { return []; }
  setAnnotationMarkers() { /* the tools list their markers */ }
  clientToPage() { return null; }
  destroy() { this.destroyed = true; }
}

interface Rig {
  host: PdfHost;
  frames: ToHostMessage[];
  viewer(): FakeViewer;
  send(message: ToPdfMessage): void;
  fetch: ReturnType<typeof vi.fn>;
  worker: { terminate: ReturnType<typeof vi.fn> };
  pdfjs: { GlobalWorkerOptions: { workerPort?: unknown } };
}

const rigs: Rig[] = [];

function rig(fetchImpl?: (url: string) => Promise<unknown>): Rig {
  const element = document.createElement('div');
  document.body.appendChild(element);
  const frames: ToHostMessage[] = [];
  let created: FakeViewer | null = null;
  const worker = { terminate: vi.fn() };
  const pdfjs = { GlobalWorkerOptions: {} as { workerPort?: unknown } };
  const fetchMock = vi.fn(fetchImpl ?? (async () => ({ status: 206, arrayBuffer: async () => new ArrayBuffer(0) })));
  const host = createPdfHost({
    element,
    post: frame => { const parsed = parseToHost(frame); if (!parsed.ok) throw new Error(`the host posted an invalid frame: ${parsed.detail}`); frames.push(parsed.message); },
    pdfjs: pdfjs as unknown as PdfJsModule,
    createWorker: () => worker as unknown as Worker,
    fetch: fetchMock as unknown as typeof fetch,
    createViewer: options => (created = new FakeViewer(options)) as unknown as PdfViewer,
    randomBytes: count => Uint8Array.from({ length: count }, (_, i) => (i * 31 + 7) & 0xff),
    flushDelayMs: 0,
  });
  const r: Rig = {
    host, frames, fetch: fetchMock, worker, pdfjs,
    viewer: () => created!,
    send(message) {
      const encoded = encodeToPdf(message);
      if (!encoded.ok) throw new Error(encoded.detail);
      host.receive(encoded.frame);
    },
  };
  rigs.push(r);
  return r;
}

afterEach(() => {
  while (rigs.length) rigs.pop()!.host.destroy();
  document.body.replaceChildren();
  document.body.removeAttribute('style');
});

const tick = (ms = 0): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
const only = <T extends ToHostMessage['type']>(r: Rig, type: T): Array<Extract<ToHostMessage, { type: T }>> => r.frames.filter((f): f is Extract<ToHostMessage, { type: T }> => f.type === type);

describe('the PDF host: protocol', () => {
  it('announces the protocol version it speaks', () => {
    expect(parseToHost(readyFrame())).toEqual({ ok: true, message: { type: 'ready', protocol: PDF_BRIDGE_PROTOCOL_VERSION } });
  });

  it('answers a malformed frame with bad-frame and a frame of another protocol with bad-version, and keeps working', () => {
    const r = rig();
    r.host.receive('garbage');
    r.host.receive('{"v":2,"type":"open","length":3}');
    r.host.receive(JSON.stringify({ v: 1, type: 'open', length: 'big' }));
    expect(only(r, 'error').map(e => e.code)).toEqual(['bad-frame', 'bad-version', 'bad-frame']);
    r.send({ type: 'open', length: 100 });
    expect(r.viewer()).toBeDefined();
  });

  it('applies the theme as the viewer variables and the page colours', () => {
    const r = rig();
    r.send({ type: 'theme', background: '#101010', foreground: '#eeeeee', focus: '#3b82f6', match: '#ffe600', matchCurrent: '#ff8800' });
    expect(document.documentElement.style.getPropertyValue('--pdfv-focus')).toBe('#3b82f6');
    expect(document.documentElement.style.getPropertyValue('--pdfv-match')).toBe('#ffe600');
    expect(document.documentElement.style.getPropertyValue('--pdfv-match-current')).toBe('#ff8800');
    expect(document.body.style.background).toContain('rgb(16, 16, 16)');
  });
});

describe('the PDF host: opening and the one blob URL', () => {
  it('opens a range source of the length native gave, with a classic worker, and reads exactly the blob URL with the range in the query', async () => {
    const bytes = new Uint8Array(100).fill(9);
    const r = rig(async () => ({ status: 206, arrayBuffer: async () => bytes.buffer.slice(0) }));
    r.send({ type: 'open', length: 1000 });
    expect(r.pdfjs.GlobalWorkerOptions.workerPort).toBe(r.worker);
    const source = r.viewer().loaded as { range: { length: number; rangeChunkSize: number; readRange(b: number, e: number): Promise<Uint8Array> } };
    expect(source.range.length).toBe(1000);
    const chunk = await source.range.readRange(200, 300);
    expect(chunk.byteLength).toBe(100);
    expect(r.fetch).toHaveBeenCalledTimes(1);
    const [url, init] = r.fetch.mock.calls[0]!;
    expect(url).toBe(`${PDF_BLOB_URL}?b=200&e=299`);
    expect(init).toMatchObject({ cache: 'no-store', credentials: 'omit', redirect: 'error' });
    expect(Object.keys(init as object)).not.toContain('headers');
  });

  it('reports range-failed once for a refused or short range, and swallows the generic pdf.js failure that follows', async () => {
    const r = rig(async () => ({ status: 403, arrayBuffer: async () => new ArrayBuffer(0) }));
    r.send({ type: 'open', length: 1000 });
    const source = r.viewer().loaded as { range: { readRange(b: number, e: number): Promise<Uint8Array> } };
    await expect(source.range.readRange(0, 10)).rejects.toThrow();
    await expect(source.range.readRange(0, 10)).rejects.toThrow();
    r.viewer().emit('error', { kind: 'unexpected', message: 'x' });
    expect(only(r, 'error').map(e => e.code)).toEqual(['range-failed']);
    const short = rig(async () => ({ status: 206, arrayBuffer: async () => new ArrayBuffer(3) }));
    short.send({ type: 'open', length: 1000 });
    await expect((short.viewer().loaded as { range: { readRange(b: number, e: number): Promise<Uint8Array> } }).range.readRange(0, 10)).rejects.toThrow();
    expect(only(short, 'error').map(e => e.code)).toEqual(['range-failed']);
  });

  it('accepts the last range of the file, which is shorter than a chunk', async () => {
    const r = rig(async () => ({ status: 206, arrayBuffer: async () => new ArrayBuffer(40) }));
    r.send({ type: 'open', length: 1040 });
    const range = (r.viewer().loaded as { range: { readRange(b: number, e: number): Promise<Uint8Array> } }).range;
    await expect(range.readRange(1000, 1000 + 262144)).resolves.toHaveProperty('byteLength', 40);
  });

  it('maps the viewer events to frames, including the closed error words', async () => {
    const r = rig();
    r.send({ type: 'open', length: 1000, page: 2 });
    const v = r.viewer();
    v.outline = [
      { id: 'a', title: '  Chapter   one ', level: 0, pageIndex: 0, children: [{ id: 'b', title: 'Section', level: 1, pageIndex: 3, children: [] }] },
      { id: 'c', title: 'No page', level: 0, pageIndex: null, children: [] },
    ];
    v.currentPage = 2;
    v.emit('documentloaded', { numPages: 5 });
    await tick(5);
    expect(only(r, 'document')).toEqual([{ type: 'document', numPages: 5 }]);
    expect(v.calls).toContainEqual(['scrollToPage', 2]);
    expect(only(r, 'outline')).toEqual([{ type: 'outline', items: [{ title: 'Chapter one', pageIndex: 0, depth: 0 }, { title: 'Section', pageIndex: 3, depth: 1 }] }]);
    v.emit('pagechange', { pageIndex: 4, numPages: 5 });
    v.emit('zoomchange', { mode: 'fit-width', factor: 1.25, scale: 1.6 });
    v.emit('rotationchange', { rotation: 90 });
    v.emit('find', { query: 'abc', count: 3, current: 1, searching: false, truncated: false, caseSensitive: false } as never);
    v.emit('markerschange', { markers: [{ id: 'm1', kind: 'highlight', pageIndex: 1, label: 'quoted' }] });
    v.emit('error', { kind: 'password', message: 'p' });
    expect(only(r, 'page').at(-1)).toEqual({ type: 'page', pageIndex: 4, numPages: 5 });
    expect(only(r, 'zoom')).toEqual([{ type: 'zoom', mode: 'fit-width', factor: 1.25 }]);
    expect(only(r, 'rotation')).toEqual([{ type: 'rotation', rotation: 90 }]);
    expect(only(r, 'find')).toEqual([{ type: 'find', query: 'abc', count: 3, current: 1, searching: false, truncated: false }]);
    expect(only(r, 'markers')[0]!.markers).toEqual([{ id: 'm1', kind: 'highlight', pageIndex: 1, label: 'quoted' }]);
    expect(only(r, 'error').map(e => e.code)).toEqual(['password']);
  });

  it('forwards only a link click the viewer filtered, and nothing else leaves', () => {
    const r = rig();
    r.send({ type: 'open', length: 10 });
    r.viewer().options.onLinkClick?.('https://example.com/x');
    r.viewer().options.onLinkClick?.('javascript:alert(1)');
    expect(only(r, 'link-click')).toEqual([{ type: 'link-click', url: 'https://example.com/x' }]);
  });

  it('drives the viewer from view commands', () => {
    const r = rig();
    r.send({ type: 'open', length: 10 });
    r.send({ type: 'go-to-page', pageIndex: 7 });
    r.send({ type: 'zoom', action: 'in' });
    r.send({ type: 'zoom', action: 'out' });
    r.send({ type: 'zoom', action: 'fit-width' });
    r.send({ type: 'zoom', action: 'fit-page' });
    r.send({ type: 'zoom', action: 'set', factor: 2 });
    r.send({ type: 'rotate', degrees: 90 });
    r.send({ type: 'find', action: 'query', query: 'needle' });
    r.send({ type: 'find', action: 'next' });
    r.send({ type: 'find', action: 'previous' });
    r.send({ type: 'find', action: 'clear' });
    expect(r.viewer().calls.map(c => c[0])).toEqual(['load', 'scrollToPage', 'zoomIn', 'zoomOut', 'fitWidth', 'fitPage', 'setZoom', 'rotateBy', 'find', 'findNext', 'findPrevious', 'findClear']);
  });

  it('terminates the worker and destroys the viewer on destroy', () => {
    const r = rig();
    r.send({ type: 'open', length: 10 });
    r.host.destroy();
    expect(r.worker.terminate).toHaveBeenCalled();
    expect(r.viewer().destroyed).toBe(true);
  });
});

/** A layer document on the "other device": returns its full state and a way to make an incremental update. */
function remoteLayer() {
  const doc = new Y.Doc();
  const layer = new AnnotationLayer(doc, { newId: (() => { let n = 0; return () => `r${++n}`; })() });
  return { doc, layer, state: () => bytesToBase64(Y.encodeStateAsUpdate(doc)) };
}

describe('the PDF host: the annotation layer over the bridge', () => {
  it('opens the layer from the Hub snapshot, shows remote updates without echoing them, and sends local ones once', async () => {
    const other = remoteLayer();
    other.layer.addTextBox({ pageIndex: 0, rect: { x: 10, y: 10, width: 100, height: 30 }, text: 'from the Hub' });
    const r = rig();
    r.send({ type: 'open', length: 10 });
    r.send({ type: 'layer-init', docId: DOC_ID, writable: true, stateBase64: other.state() });
    expect(r.host.layer()!.list(0).map(a => a.kind)).toEqual(['textbox']);
    await tick(5);
    expect(only(r, 'layer-update')).toEqual([]);

    // A remote update from native is applied and never echoed.
    const before = Y.encodeStateVector(other.doc);
    other.layer.addComment({ pageIndex: 1, target: { point: [5, 5] }, text: 'remote note' });
    const update = bytesToBase64(Y.encodeStateAsUpdate(other.doc, before));
    r.send({ type: 'layer-updates', updates: [update] });
    expect(r.host.layer()!.list(1)).toHaveLength(1);
    await tick(5);
    expect(only(r, 'layer-update')).toEqual([]);

    // A local write is sent as numbered updates.
    r.host.layer()!.addTextBox({ pageIndex: 2, rect: { x: 1, y: 1, width: 50, height: 20 }, text: 'mine' });
    await tick(5);
    const updates = only(r, 'layer-update');
    expect(updates.map(u => u.seq)).toEqual([1]);
    // Applying that update to the other device converges.
    Y.applyUpdate(other.doc, Uint8Array.from(Buffer.from(updates[0]!.updateBase64, 'base64')));
    expect(other.layer.list(2).map(a => a.kind)).toEqual(['textbox']);
  });

  it('answers a snapshot request with the full state and refuses a damaged layer without opening it', () => {
    const other = remoteLayer();
    other.layer.addTextBox({ pageIndex: 0, rect: { x: 1, y: 1, width: 10, height: 10 }, text: 'kept' });
    const r = rig();
    r.send({ type: 'layer-init', docId: DOC_ID, writable: true, stateBase64: other.state() });
    r.send({ type: 'layer-snapshot-request' });
    const snapshot = only(r, 'layer-snapshot')[0]!;
    const copy = new Y.Doc();
    Y.applyUpdate(copy, Uint8Array.from(Buffer.from(snapshot.stateBase64, 'base64')));
    expect(new AnnotationLayer(copy).list(0)).toHaveLength(1);

    const bad = rig();
    bad.send({ type: 'layer-init', docId: DOC_ID, writable: true, stateBase64: bytesToBase64(new Uint8Array([255, 255, 255, 255])) });
    expect(only(bad, 'layer-error')).toEqual([{ type: 'layer-error', code: 'init-failed' }]);
    expect(bad.host.layer()).toBeNull();
    bad.send({ type: 'layer-updates', updates: [bytesToBase64(new Uint8Array([1, 2, 3]))] });
    expect(only(bad, 'layer-error').map(e => e.code)).toEqual(['init-failed', 'apply-failed']);
  });

  it('keeps the tools off until the document and the layer are both open, then reports the tool state', async () => {
    const r = rig();
    r.send({ type: 'open', length: 10 });
    r.send({ type: 'layer-init', docId: DOC_ID, writable: true, stateBase64: '' });
    expect(r.host.tools()).toBeNull();
    r.viewer().emit('documentloaded', { numPages: 3 });
    expect(r.host.tools()).not.toBeNull();
    const first = only(r, 'tool-state').at(-1)!.state;
    expect(first).toMatchObject({ tool: 'select', writable: true, penSeen: false });
    // Without a pen the ink tools are refused; the text tools are not.
    expect(first.available).toEqual(expect.arrayContaining(['select', 'highlight', 'underline', 'strikeout', 'note', 'textbox']));
    expect(first.available).not.toContain('pen');
    r.send({ type: 'tool', tool: 'pen' });
    const refused = only(r, 'tool-state').at(-1)!.state;
    expect(refused.tool).toBe('select');
    expect(refused.notice).toContain('connect a pen');
    // Turning the finger toggle on makes ink available, and the pen tool can be chosen.
    r.send({ type: 'finger-or-mouse', on: true });
    expect(only(r, 'tool-state').at(-1)!.state.available).toContain('pen');
    r.send({ type: 'tool', tool: 'pen' });
    expect(only(r, 'tool-state').at(-1)!.state.tool).toBe('pen');
    r.send({ type: 'ink-style', brush: 'marker', size: 4, color: '#d32f2f' });
    expect(r.host.inkToolState().get().pen).toMatchObject({ brush: 'marker', size: 4, color: '#d32f2f' });
    r.send({ type: 'ink-style', brush: 'highlighter', size: 16, color: '#ffe60066' });
    expect(r.host.inkToolState().get().highlighter).toMatchObject({ size: 16, color: '#ffe60066' });
    r.send({ type: 'tool', tool: 'marker' });
    expect(r.host.inkToolState().get().tool).toBe('highlighter');
    // A layer that stops being writable ends the writing tool.
    r.send({ type: 'layer-writable', writable: false });
    const readOnly = only(r, 'tool-state').at(-1)!.state;
    expect(readOnly).toMatchObject({ tool: 'select', writable: false });
    expect(readOnly.available).toEqual(['select']);
  });

  it('refuses a native stroke when no page is under the pen or the layer is read-only, and asks native to drop the wet copy', () => {
    const r = rig();
    r.send({ type: 'open', length: 10 });
    const columns = { x: [1, 2], y: [1, 2], t: [0, 4], pressure: [0.5, 0.5], tilt: [0, 0], orientation: [0, 0] };
    const stroke = { type: 'ink-stroke-columns', pageIndex: 0, strokeId: 's1', tool: 'pen', brush: 'pressure-pen', size: 2, startTime: 5, count: 2, ...columns } as const;
    r.send(stroke);
    expect(only(r, 'ink-cancel')).toEqual([{ type: 'ink-cancel', pageIndex: 0, strokeId: 's1', reason: 'read-only' }]);
    r.send({ type: 'layer-init', docId: DOC_ID, writable: true, stateBase64: '' });
    r.viewer().emit('documentloaded', { numPages: 1 });
    r.send({ ...stroke, strokeId: 's2' });
    expect(only(r, 'ink-cancel').at(-1)).toEqual({ type: 'ink-cancel', pageIndex: 0, strokeId: 's2', reason: 'missing-block' });
  });

  it('reports no wet-layer rect while no drawing tool is chosen', async () => {
    const r = rig();
    r.send({ type: 'open', length: 10 });
    r.send({ type: 'layer-init', docId: DOC_ID, writable: true, stateBase64: '' });
    r.viewer().emit('documentloaded', { numPages: 1 });
    await tick(40);
    const rects = only(r, 'ink-rect');
    expect(rects.every(rect => !rect.visible)).toBe(true);
  });

  it('runs the undo and escape commands and ignores them without tools', () => {
    const r = rig();
    r.send({ type: 'command', command: 'undo' });
    r.send({ type: 'open', length: 10 });
    r.send({ type: 'layer-init', docId: DOC_ID, writable: true, stateBase64: '' });
    r.viewer().emit('documentloaded', { numPages: 1 });
    r.send({ type: 'tool', tool: 'note' });
    expect(only(r, 'tool-state').at(-1)!.state.tool).toBe('note');
    r.send({ type: 'command', command: 'escape' });
    expect(only(r, 'tool-state').at(-1)!.state.tool).toBe('select');
    r.send({ type: 'command', command: 'undo' });
    r.send({ type: 'command', command: 'redo' });
    r.send({ type: 'command', command: 'delete-selection' });
  });
});
