import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  PDF_BLOB_URL, PDF_BRIDGE_PROTOCOL_VERSION, base64ToBytes, bytesToBase64, encodeToHost, parseToPdf, type ToHostMessage, type ToPdfMessage,
} from '@dude-devtools/savesphere/bridge/index';
import { pdfAnnotationsDocId } from '@dude-devtools/savesphere/doc-kinds';
import type { MaterializedDoc, ReplicaChange } from '../types';
import { ReplicaError } from '../types';
import type { AttachmentRow } from '../query';
import { INITIAL_PALETTE, selectTool, selectWidth } from '../editor-host/ink-palette';
import { createPdfHostController, pdfToolOfPalette, type PdfHostReplica, type PdfLayerHub } from './controller';
import { LAYER_NOTES, PDF_ERROR_SENTENCES, PDF_HOST_SENTENCES, sentenceForError } from './errors';
import { PDF_WEBVIEW_NATIVE_ID, PDF_WEBVIEW_SECURITY_PROPS, allowPdfWebViewRequest, pdfHttpErrorAction, pdfSource } from './security';
import { isViewablePdf, privatePathOfUri, resolvePdfSource, type PdfSource } from './source';

const SHA = 'c'.repeat(64);
const DOC_ID = pdfAnnotationsDocId('att-1', SHA);
const source: PdfSource = { itemId: 'item-1', attachmentId: 'att-1', name: 'a.pdf', sha256: SHA, path: `/data/user/0/app/files/savesphere-blobs/${SHA}`, length: 12345, docId: DOC_ID, trashed: false };
const bytes = (...v: number[]): Uint8Array => Uint8Array.from(v);
const theme = () => ({ background: '#101010', foreground: '#eeeeee', focus: '#3b82f6', match: '#ffe600', matchCurrent: '#ff8800' });
const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 5));

function fakeReplica(initial: MaterializedDoc | null) {
  let doc = initial;
  const listeners = new Set<(change: ReplicaChange) => void>();
  const appended: Uint8Array[] = [];
  const state = { appendError: null as Error | null, snapshots: 0 };
  let opCounter = 0;
  const replica: PdfHostReplica = {
    materializeDoc: async () => doc,
    appendLocalUpdate: async (_target, b) => {
      if (state.appendError !== null) throw state.appendError;
      appended.push(b);
      const opId = `op-${++opCounter}`;
      if (doc !== null) doc = { ...doc, pending: [...doc.pending, { opId, bytes: b }] };
      return { opId, localId: opCounter, duplicate: false };
    },
    applyDocSnapshot: async (_target, b, seq) => {
      state.snapshots++;
      doc = { itemId: 'item-1', docId: DOC_ID, kind: 'pdf-annotations', snapshot: b, updates: [], pending: [], baseSeq: seq, lastSeq: seq };
    },
    onChange: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
  return {
    replica, appended, state,
    set: (next: MaterializedDoc | null) => { doc = next; },
    emit: (change: ReplicaChange) => { for (const l of listeners) l(change); },
  };
}
const stored = (over: Partial<MaterializedDoc> = {}): MaterializedDoc => ({ itemId: 'item-1', docId: DOC_ID, kind: 'pdf-annotations', snapshot: null, updates: [], pending: [], baseSeq: 0, lastSeq: 0, ...over });
const docChange = (docId = DOC_ID): ReplicaChange => ({ kind: 'doc', itemId: 'item-1', docId } as ReplicaChange);

function rig(initial: MaterializedDoc | null, over: { hub?: PdfLayerHub | null; source?: PdfSource; ink?: boolean } = {}) {
  const store = fakeReplica(initial);
  const frames: ToPdfMessage[] = [];
  const ink = { ack: vi.fn(), cancel: vi.fn() };
  const controller = createPdfHostController({
    replica: store.replica, source: over.source ?? source, hub: () => over.hub ?? null, theme, foregroundHex: () => '#eeeeee',
    post: frame => { const parsed = parseToPdf(frame); if (!parsed.ok) throw new Error(`native posted an invalid frame: ${parsed.detail}`); frames.push(parsed.message); },
    ...(over.ink === false ? {} : { ink }), inkAckTimeoutMs: 0,
  });
  const fromPage = (message: ToHostMessage) => {
    const encoded = encodeToHost(message);
    if (!encoded.ok) throw new Error(encoded.detail);
    return controller.receive(encoded.frame);
  };
  return { ...store, frames, ink, controller, fromPage, of: <T extends ToPdfMessage['type']>(type: T) => frames.filter((f): f is Extract<ToPdfMessage, { type: T }> => f.type === type) };
}

const ready: ToHostMessage = { type: 'ready', protocol: PDF_BRIDGE_PROTOCOL_VERSION };

describe('PDF host controller: opening', () => {
  it('answers ready with the theme, the file length and the stored layer in order', async () => {
    const r = rig(stored({ snapshot: bytes(1, 2), updates: [{ seq: 4, bytes: bytes(3) }], pending: [{ opId: 'p1', bytes: bytes(4) }], lastSeq: 4 }));
    await r.fromPage(ready);
    expect(r.frames.map(f => f.type)).toEqual(['theme', 'open', 'layer-init', 'layer-updates']);
    expect(r.of('open')[0]).toEqual({ type: 'open', length: 12345 });
    expect(r.of('layer-init')[0]).toEqual({ type: 'layer-init', docId: DOC_ID, writable: true, stateBase64: bytesToBase64(bytes(1, 2)) });
    expect(r.of('layer-updates')[0]!.updates.map(u => Array.from(base64ToBytes(u)))).toEqual([[3], [4]]);
    expect(r.controller.state()).toMatchObject({ phase: 'open', layer: 'ready', layerNote: null });
  });

  it('refuses a page of another protocol version', async () => {
    const r = rig(stored());
    await r.controller.receive('{"v":9,"type":"ready","protocol":9}');
    expect(r.controller.state()).toMatchObject({ phase: 'unavailable', message: PDF_HOST_SENTENCES['bad-version'] });
  });

  it('ignores a frame it cannot read and a frame after dispose', async () => {
    const r = rig(stored());
    await r.controller.receive('garbage');
    await r.controller.receive(42);
    expect(r.controller.state().phase).toBe('waiting');
    r.controller.dispose();
    await r.fromPage(ready);
    expect(r.frames).toEqual([]);
  });

  it('registers and pulls the layer on first open when the replica has no row, then writes', async () => {
    const hub: PdfLayerHub = {
      ensureAnnotationLayer: vi.fn(async () => ({ docId: DOC_ID })),
      getDoc: vi.fn(async () => ({ state: bytesToBase64(bytes(7, 7)), seq: 3, bytes: 2 })),
    };
    const r = rig(null, { hub });
    await r.fromPage(ready);
    expect(hub.ensureAnnotationLayer).toHaveBeenCalledWith('item-1', 'att-1');
    expect(hub.getDoc).toHaveBeenCalledWith('item-1', DOC_ID);
    expect(r.state.snapshots).toBe(1);
    expect(r.of('layer-init')[0]).toMatchObject({ writable: true, stateBase64: bytesToBase64(bytes(7, 7)) });
    expect(r.controller.state().layer).toBe('ready');
  });

  it('opens read-only with a calm note offline with no row, or when the Hub refuses, and never sends a layer', async () => {
    const offline = rig(null);
    await offline.fromPage(ready);
    expect(offline.of('layer-init')).toEqual([]);
    expect(offline.of('open')).toHaveLength(1);
    expect(offline.controller.state()).toMatchObject({ phase: 'open', layer: 'view-only', layerNote: LAYER_NOTES['needs-connection'] });
    const refused = rig(null, { hub: { ensureAnnotationLayer: async () => { throw new Error('403'); }, getDoc: async () => { throw new Error('x'); } } });
    await refused.fromPage(ready);
    expect(refused.controller.state()).toMatchObject({ layer: 'view-only', layerNote: LAYER_NOTES['needs-connection'] });
    const wrongDoc = rig(null, { hub: { ensureAnnotationLayer: async () => ({ docId: `pdf-annotations:other:${SHA}` }), getDoc: async () => ({ state: '', seq: 0, bytes: 0 }) } });
    await wrongDoc.fromPage(ready);
    expect(wrongDoc.of('layer-init')).toEqual([]);
  });

  it('keeps a removed attachment read-only, and a layer over 4 MiB unopened', async () => {
    const trashed = rig(stored(), { source: { ...source, trashed: true } });
    await trashed.fromPage(ready);
    expect(trashed.of('layer-init')[0]!.writable).toBe(false);
    expect(trashed.controller.state()).toMatchObject({ layer: 'view-only', layerNote: LAYER_NOTES['read-only'] });
    const huge = rig(stored({ snapshot: new Uint8Array(4 * 1024 * 1024 + 1) }));
    await huge.fromPage(ready);
    expect(huge.of('layer-init')).toEqual([]);
    expect(huge.controller.state().layerNote).toBe(LAYER_NOTES['doc-too-large']);
  });
});

describe('PDF host controller: the layer', () => {
  it('stores a local update, acknowledges it, and does not echo it back when the numbered copy returns', async () => {
    const r = rig(stored());
    await r.fromPage(ready);
    await r.fromPage({ type: 'layer-update', seq: 1, updateBase64: bytesToBase64(bytes(9, 9, 9)) });
    expect(r.appended.map(b => Array.from(b))).toEqual([[9, 9, 9]]);
    expect(r.of('layer-ack')).toEqual([{ type: 'layer-ack', seq: 1 }]);
    r.set(stored({ updates: [{ seq: 1, bytes: bytes(9, 9, 9) }], pending: [], lastSeq: 1 }));
    r.emit(docChange());
    await settle();
    expect(r.of('layer-updates')).toEqual([]);
  });

  it('sends what sync stored from elsewhere, once, and a rebase as layer-state', async () => {
    const r = rig(stored());
    await r.fromPage(ready);
    r.set(stored({ updates: [{ seq: 1, bytes: bytes(5) }, { seq: 2, bytes: bytes(6) }], lastSeq: 2 }));
    r.emit(docChange());
    await settle();
    expect(r.of('layer-updates').map(m => m.updates.map(u => Array.from(base64ToBytes(u))))).toEqual([[[5], [6]]]);
    r.emit(docChange());
    await settle();
    expect(r.of('layer-updates')).toHaveLength(1);
    r.set(stored({ snapshot: bytes(8), baseSeq: 9, updates: [], lastSeq: 9 }));
    r.emit(docChange());
    await settle();
    expect(r.of('layer-state')).toEqual([{ type: 'layer-state', stateBase64: bytesToBase64(bytes(8)) }]);
  });

  it('ignores changes of other documents', async () => {
    const r = rig(stored());
    await r.fromPage(ready);
    r.set(stored({ updates: [{ seq: 1, bytes: bytes(5) }], lastSeq: 1 }));
    r.emit(docChange('note-body:item-1'));
    await settle();
    expect(r.of('layer-updates')).toEqual([]);
  });

  it('goes read-only with a sentence when the store refuses an update, and stores nothing more', async () => {
    const r = rig(stored());
    await r.fromPage(ready);
    r.state.appendError = new ReplicaError('update-too-large', 'x');
    await r.fromPage({ type: 'layer-update', seq: 1, updateBase64: bytesToBase64(bytes(1)) });
    expect(r.controller.state()).toMatchObject({ layer: 'view-only', layerNote: LAYER_NOTES['update-too-large'] });
    expect(r.of('layer-writable')).toEqual([{ type: 'layer-writable', writable: false }]);
    expect(r.of('layer-ack')).toEqual([]);
    r.state.appendError = null;
    await r.fromPage({ type: 'layer-update', seq: 2, updateBase64: bytesToBase64(bytes(2)) });
    expect(r.appended).toEqual([]);
    const other = rig(stored());
    await other.fromPage(ready);
    other.state.appendError = new Error('disk');
    await other.fromPage({ type: 'layer-update', seq: 1, updateBase64: bytesToBase64(bytes(1)) });
    expect(other.controller.state().layerNote).toBe(LAYER_NOTES['save-failed']);
  });

  it('turns the page\'s layer errors into read-only sentences and answers flush from the snapshot', async () => {
    const r = rig(stored());
    await r.fromPage(ready);
    const flushed = r.controller.flush(50);
    expect(r.of('layer-snapshot-request')).toHaveLength(1);
    await r.fromPage({ type: 'layer-snapshot', stateBase64: bytesToBase64(bytes(1)) });
    await expect(flushed).resolves.toBe(true);
    await r.fromPage({ type: 'layer-error', code: 'doc-too-large' });
    expect(r.controller.state().layerNote).toBe(LAYER_NOTES['doc-too-large']);
    await expect(r.controller.flush(10)).resolves.toBe(true);
  });
});

describe('PDF host controller: view state and errors', () => {
  it('keeps the page, zoom, find, outline and marker state the toolbar shows', async () => {
    const r = rig(stored());
    await r.fromPage(ready);
    await r.fromPage({ type: 'document', numPages: 12 });
    await r.fromPage({ type: 'page', pageIndex: 3, numPages: 12 });
    await r.fromPage({ type: 'zoom', mode: 'fit-width', factor: 1.2 });
    await r.fromPage({ type: 'find', query: 'abc', count: 4, current: 2, searching: false, truncated: false });
    await r.fromPage({ type: 'outline', items: [{ title: 'One', pageIndex: 0, depth: 0 }] });
    await r.fromPage({ type: 'markers', markers: [{ id: 'm1', kind: 'highlight', pageIndex: 1, label: 'x' }] });
    await r.fromPage({ type: 'rotation', rotation: 90 });
    expect(r.controller.state()).toMatchObject({ numPages: 12, page: 3, zoom: { mode: 'fit-width', factor: 1.2 }, find: { count: 4, current: 2 }, outline: [{ title: 'One' }], markers: [{ id: 'm1' }], rotation: 90 });
  });

  it('shows the same calm sentences as the web for password-protected, damaged, missing and too-large files', async () => {
    for (const code of ['password', 'invalid', 'missing', 'too-large', 'cancelled', 'unexpected'] as const) {
      const r = rig(stored());
      await r.fromPage(ready);
      await r.fromPage({ type: 'error', code });
      expect(r.controller.state()).toMatchObject({ phase: 'unavailable', message: PDF_ERROR_SENTENCES[code] });
    }
    expect(PDF_ERROR_SENTENCES.password).toBe('This PDF is password-protected; remove the password first.');
    const range = rig(stored());
    await range.fromPage({ type: 'error', code: 'range-failed' });
    expect(range.controller.state().message).toBe(sentenceForError('range-failed'));
    const bad = rig(stored());
    await bad.fromPage(ready);
    await bad.fromPage({ type: 'error', code: 'bad-frame' });
    expect(bad.controller.state().phase).toBe('open');
  });

  it('is unavailable when the WebView fails, and holds a tapped link until it is dismissed', async () => {
    const r = rig(stored());
    r.controller.webViewFailed('render-process-gone');
    expect(r.controller.state()).toMatchObject({ phase: 'unavailable', message: PDF_HOST_SENTENCES['render-process-gone'] });
    const l = rig(stored());
    await l.fromPage({ type: 'link-click', url: 'https://example.com/x' });
    expect(l.controller.state().pendingLink).toBe('https://example.com/x');
    l.controller.dismissLink();
    expect(l.controller.state().pendingLink).toBeNull();
  });

  it('sends view commands as bridge frames and refuses bad page numbers', () => {
    const r = rig(stored());
    r.controller.goToPage(4); r.controller.goToPage(-1); r.controller.goToPage(1.5);
    r.controller.zoom('in'); r.controller.rotate(90); r.controller.find('query', 'needle'); r.controller.find('next'); r.controller.command('undo'); r.controller.setFingerOrMouse(true);
    expect(r.frames).toEqual([
      { type: 'go-to-page', pageIndex: 4 }, { type: 'zoom', action: 'in' }, { type: 'rotate', degrees: 90 }, { type: 'find', action: 'query', query: 'needle' },
      { type: 'find', action: 'next' }, { type: 'command', command: 'undo' }, { type: 'finger-or-mouse', on: true },
    ]);
  });
});

const toolState = (tool: 'select' | 'pen' | 'marker' = 'pen'): ToHostMessage => ({ type: 'tool-state', state: { tool, penSeen: true, fingerOrMouse: false, writable: true, canUndo: false, canRedo: false, available: ['select', 'pen', 'marker'], notice: null } });
const columns = { x: [1, 2], y: [1, 2], t: [0, 8], pressure: [0.5, 0.5], tilt: [0, 0], orientation: [0, 0] };
const stroke = (over: Record<string, unknown> = {}) => ({ strokeId: 's1', tool: 'pen', brush: 'pressure-pen', size: 4.8, startTime: 10, count: 2, ...columns, ...over });
const rect = (pageIndex: number, over: Partial<Extract<ToHostMessage, { type: 'ink-rect' }>> = {}): ToHostMessage => ({ type: 'ink-rect', pageIndex, visible: true, x: 0, y: 0, width: 100, height: 100, scale: 2, zoom: 1, ...over });

describe('PDF host controller: the ink wet layer', () => {
  it('maps the palette to the page\'s tools and sends the ink style', async () => {
    expect(pdfToolOfPalette(INITIAL_PALETTE)).toBe('select');
    expect(pdfToolOfPalette(selectTool(INITIAL_PALETTE, 'highlighter'))).toBe('marker');
    expect(pdfToolOfPalette(selectTool(INITIAL_PALETTE, 'eraser'))).toBe('eraser');
    const r = rig(stored());
    await r.fromPage(ready);
    r.controller.setPalette(selectWidth(selectTool(INITIAL_PALETTE, 'pen'), 2));
    expect(r.frames.slice(-2)).toEqual([{ type: 'ink-style', brush: 'pressure-pen', size: 4, color: 'auto' }, { type: 'tool', tool: 'pen' }]);
    r.controller.setPalette(selectTool(INITIAL_PALETTE, 'eraser'));
    expect(r.frames.at(-1)).toEqual({ type: 'tool', tool: 'eraser' });
    r.controller.setTextTool('highlight');
    expect(r.frames.at(-1)).toEqual({ type: 'tool', tool: 'highlight' });
  });

  it('enables the wet layer only with a writable layer, a drawing tool and a visible page rect, scaled by the page zoom', async () => {
    const r = rig(stored());
    await r.fromPage(ready);
    r.controller.setPalette(selectTool(INITIAL_PALETTE, 'pen'));
    await r.fromPage(toolState('pen'));
    expect(r.controller.ink().enabled).toBe(false);
    await r.fromPage(rect(2, { x: 10, y: 20, width: 300, height: 400, scale: 2.5, zoom: 1.5 }));
    const ink = r.controller.ink();
    expect(ink).toMatchObject({ enabled: true, rect: { x: 10, y: 20, width: 300, height: 400 }, scale: 2.5, pageIndex: 2, inking: true });
    expect(ink.wet!.size).toBeCloseTo(2.4 * 1.5);
    r.controller.setPalette(selectTool(INITIAL_PALETTE, 'eraser'));
    expect(r.controller.ink().enabled).toBe(false);
    r.controller.setPalette(selectTool(INITIAL_PALETTE, 'pen'));
    expect(r.controller.ink().enabled).toBe(true);
    await r.fromPage(rect(2, { visible: false, x: 0, y: 0, width: 0, height: 0 }));
    expect(r.controller.ink()).toMatchObject({ enabled: false, rect: null });
    const view = rig(null);
    await view.fromPage(ready);
    view.controller.setPalette(selectTool(INITIAL_PALETTE, 'pen'));
    await view.fromPage(toolState('pen'));
    await view.fromPage(rect(0));
    expect(view.controller.ink().enabled).toBe(false);
  });

  it('forwards a finished stroke once with the page index, and acknowledges or cancels the wet copy from the page\'s answer', async () => {
    const r = rig(stored());
    await r.fromPage(ready);
    r.controller.setPalette(selectTool(INITIAL_PALETTE, 'pen'));
    await r.fromPage(rect(3));
    r.controller.nativeStrokeFinished(stroke());
    r.controller.nativeStrokeFinished(stroke());
    const sent = r.of('ink-stroke-columns');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ pageIndex: 3, strokeId: 's1', tool: 'pen', size: 4.8, count: 2 });
    expect('blockId' in sent[0]!).toBe(false);
    await r.fromPage({ type: 'ink-ack', pageIndex: 9, strokeId: 's1' });
    expect(r.ink.ack).not.toHaveBeenCalled();
    await r.fromPage({ type: 'ink-ack', pageIndex: 3, strokeId: 's1' });
    expect(r.ink.ack).toHaveBeenCalledWith('s1');
    r.controller.nativeStrokeFinished(stroke({ strokeId: 's2' }));
    await r.fromPage({ type: 'ink-cancel', pageIndex: 3, strokeId: 's2', reason: 'limit' });
    expect(r.ink.cancel).toHaveBeenCalledWith('s2');
    await r.fromPage({ type: 'ink-ack', pageIndex: 3, strokeId: 'never' });
    expect(r.ink.ack).toHaveBeenCalledTimes(1);
  });

  it('cancels the wet copy at once when no page is under the pen, the layer is read-only or the stroke is malformed', async () => {
    const r = rig(stored());
    await r.fromPage(ready);
    r.controller.nativeStrokeFinished(stroke());
    expect(r.ink.cancel).toHaveBeenCalledWith('s1');
    await r.fromPage(rect(0, { width: 10, height: 10 }));
    r.controller.nativeStrokeFinished({ strokeId: 's2', count: 3 });
    expect(r.ink.cancel).toHaveBeenCalledWith('s2');
    expect(r.of('ink-stroke-columns')).toEqual([]);
    const view = rig(null);
    await view.fromPage(ready);
    view.controller.nativeStrokeFinished(stroke());
    expect(view.ink.cancel).toHaveBeenCalledWith('s1');
  });

  it('sends side-button eraser samples to the page under the pen', async () => {
    const r = rig(stored());
    await r.fromPage(ready);
    r.controller.nativeEraserGesture({ phase: 'down', x: [1], y: [2] });
    expect(r.of('ink-pointer')).toEqual([]);
    await r.fromPage(rect(4, { width: 10, height: 10 }));
    r.controller.nativeEraserGesture({ phase: 'down', x: [1, 2], y: [2, 3] });
    r.controller.nativeEraserGesture({ phase: 'up', x: [3], y: [4] });
    expect(r.of('ink-pointer').map(m => [m.pageIndex, m.phase])).toEqual([[4, 'down'], [4, 'up']]);
  });

  it('drops every wet copy still waiting when the page is lost', async () => {
    const r = rig(stored());
    await r.fromPage(ready);
    r.controller.setPalette(selectTool(INITIAL_PALETTE, 'pen'));
    await r.fromPage(rect(0, { width: 10, height: 10 }));
    r.controller.nativeStrokeFinished(stroke());
    r.controller.webViewFailed('render-process-gone');
    expect(r.ink.cancel).toHaveBeenCalledWith('s1');
    expect(r.controller.ink().enabled).toBe(false);
  });
});

describe('PDF source and WebView security', () => {
  const attachment = (over: Partial<AttachmentRow> = {}): AttachmentRow => ({ id: 'att-1', itemId: 'item-1', sha256: SHA, name: 'a.pdf', mediaType: 'application/pdf', size: 12345, role: 'attachment', trashedAt: null, createdAt: '2026-12-01T00:00:00Z', blob: 'present', ...over });
  const deps = (row: AttachmentRow | null, over: { uri?: string | null; length?: number; engine?: boolean } = {}) => {
    const fetchAttachment = vi.fn(async () => undefined);
    return {
      fetchAttachment,
      deps: {
        replica: { getAttachment: async () => row, touchBlob: vi.fn(async () => undefined) },
        engine: (): { fetchAttachment(id: string): Promise<unknown> } | null => (over.engine === false ? null : { fetchAttachment }),
        files: { uriOf: async () => (over.uri === undefined ? `file:///data/user/0/app/files/savesphere-blobs/${SHA}` : over.uri) },
        native: { fileSize: async () => over.length ?? 12345 },
      },
    };
  };

  it('resolves a present PDF to its private path, length and layer id', async () => {
    const result = await resolvePdfSource(deps(attachment()).deps, 'item-1', 'att-1');
    expect(result).toEqual({ ok: true, source: { itemId: 'item-1', attachmentId: 'att-1', name: 'a.pdf', sha256: SHA, path: `/data/user/0/app/files/savesphere-blobs/${SHA}`, length: 12345, docId: DOC_ID, trashed: false } });
  });

  it('fetches an absent blob through the engine, and says so calmly when it cannot', async () => {
    const online = deps(attachment({ blob: 'absent' }));
    expect((await resolvePdfSource(online.deps, 'item-1', 'att-1')).ok).toBe(true);
    expect(online.fetchAttachment).toHaveBeenCalledWith('att-1');
    const offline = deps(attachment({ blob: 'absent' }), { engine: false });
    expect(await resolvePdfSource(offline.deps, 'item-1', 'att-1')).toMatchObject({ ok: false, message: expect.stringContaining('has not reached this device') });
    const failing = deps(attachment({ blob: 'absent' }));
    failing.deps.engine = () => ({ fetchAttachment: async () => { throw { reason: 'over-budget' }; } });
    expect(await resolvePdfSource(failing.deps, 'item-1', 'att-1')).toMatchObject({ ok: false, message: expect.stringContaining('storage budget') });
  });

  it('refuses another item\'s attachment, a non-PDF, a missing file and an oversize file', async () => {
    expect((await resolvePdfSource(deps(null).deps, 'item-1', 'att-1')).ok).toBe(false);
    expect((await resolvePdfSource(deps(attachment({ itemId: 'other' })).deps, 'item-1', 'att-1')).ok).toBe(false);
    expect(await resolvePdfSource(deps(attachment({ mediaType: 'image/png' })).deps, 'item-1', 'att-1')).toEqual({ ok: false, message: PDF_HOST_SENTENCES['not-a-pdf'] });
    expect((await resolvePdfSource(deps(attachment(), { uri: null }).deps, 'item-1', 'att-1')).ok).toBe(false);
    expect((await resolvePdfSource(deps(attachment(), { uri: 'content://x/y' }).deps, 'item-1', 'att-1')).ok).toBe(false);
    expect((await resolvePdfSource(deps(attachment(), { length: 0 }).deps, 'item-1', 'att-1')).ok).toBe(false);
    expect((await resolvePdfSource(deps(attachment(), { length: 300 * 1024 * 1024 }).deps, 'item-1', 'att-1')).ok).toBe(false);
  });

  it('turns a file URI into a private path and refuses anything else', () => {
    expect(privatePathOfUri('file:///data/user/0/app/files/x%20y')).toBe('/data/user/0/app/files/x y');
    for (const bad of ['content://a/b', 'http://a/b', 'file://host/x', '', 'file:///a/../b', 'file:///a/%2e%2e/b', 'file:///a%00b', 'file:///%E0%A4%A']) expect(privatePathOfUri(bad), bad).toBeNull();
  });

  it('offers the viewer only for a PDF that is not removed', () => {
    expect(isViewablePdf({ mediaType: 'application/pdf', trashedAt: null })).toBe(true);
    expect(isViewablePdf({ mediaType: 'Application/PDF', trashedAt: null })).toBe(true);
    expect(isViewablePdf({ mediaType: 'application/pdf', trashedAt: 'x' })).toBe(false);
    expect(isViewablePdf({ mediaType: 'image/png', trashedAt: null })).toBe(false);
  });

  it('uses the editor\'s lockdown props unchanged, navigates nowhere but about:blank, and has its own HTTP-error rule', () => {
    expect(PDF_WEBVIEW_SECURITY_PROPS).toMatchObject({ allowFileAccess: false, allowFileAccessFromFileURLs: false, allowUniversalAccessFromFileURLs: false, incognito: true, domStorageEnabled: false, cacheEnabled: false, mixedContentMode: 'never', javaScriptCanOpenWindowsAutomatically: false });
    expect(Object.keys(PDF_WEBVIEW_SECURITY_PROPS)).not.toContain('dataDetectorTypes');
    expect(allowPdfWebViewRequest({ url: 'about:blank' })).toBe(true);
    for (const url of ['https://pdf-blob.invalid/doc.pdf', 'http://a/', 'file:///x', 'content://x', 'data:text/html,x', 'intent://x', '']) expect(allowPdfWebViewRequest({ url }), url).toBe(false);
    expect(pdfSource('<p>').baseUrl).toBe('about:blank');
    expect(pdfHttpErrorAction({ url: `${PDF_BLOB_URL}?b=0&e=9`, statusCode: 416 })).toBe('ignore');
    expect(pdfHttpErrorAction({ url: 'https://example.com/', statusCode: 403 })).toBe('ignore');
    expect(pdfHttpErrorAction({ url: 'about:blank', statusCode: 500 })).toBe('failed');
    expect(pdfHttpErrorAction(null)).toBe('ignore');
  });

  it('wires the screen with a native ID, no file access prop and its own onHttpError (never the editor\'s)', () => {
    const screen = readFileSync(path.resolve(__dirname, '..', '..', 'ui', 'savesphere-pdf-viewer.tsx'), 'utf8');
    expect(screen).toContain('nativeID={PDF_WEBVIEW_NATIVE_ID}');
    expect(screen).toContain('{...PDF_WEBVIEW_SECURITY_PROPS}');
    expect(screen).toContain('pdfHttpErrorAction(');
    expect(screen).not.toMatch(/allowFileAccess|allowUniversalAccess|incognito=\{false\}|injectedJavaScript|dataDetectorTypes|editor-host\/security/);
    expect(screen).not.toMatch(/onHttpError=\{\(\) =>/);
    expect(PDF_WEBVIEW_NATIVE_ID).toBe('savesphere-pdf-webview');
    expect(screen).toContain('detach(');
  });
});
