import * as Y from 'yjs';
import { DOC_STATE_CEILING_BYTES, DOC_UPDATE_CEILING_BYTES, checkStateCeiling, checkUpdateCeiling } from '@dude-devtools/savesphere-doc';
import { packStrokeData, unpackStrokeData, type PlacedStroke } from '@dude-devtools/savesphere-ink';
import { AnnotationLayer } from '@dude-devtools/savesphere-pdf/annotations';
import {
  ANNOTATION_LOCAL_ORIGIN,
  AnnotationToolState,
  AnnotationTools,
  PdfViewer,
  configurePdfWorker,
  flattenOutline,
  toolAvailability,
  type AnnotationToolName,
  type PdfJsModule,
  type PdfViewerOptions,
} from '@dude-devtools/savesphere-pdf/viewer';
import {
  BRIDGE_INK_STROKE_MAX_BYTES,
  PDF_BLOB_URL,
  PDF_BRIDGE_PROTOCOL_VERSION,
  PDF_BRIDGE_TOOLS,
  PDF_MARKER_LABEL_CHARS,
  PDF_OUTLINE_MAX_DEPTH,
  PDF_OUTLINE_MAX_ITEMS,
  PDF_OUTLINE_TITLE_CHARS,
  bytesOf,
  bytesToBase64,
  encodeToHost,
  parseToPdf,
  type PdfBridgeError,
  type PdfBridgeTool,
  type PdfBridgeToolState,
  type ToHostMessage,
  type ToPdfMessage,
} from './bridge.js';
import { INK_LOCAL_ORIGIN, InkToolState } from './ink-authoring/index.js';
import { createPdfInkSurfaceFactory, type PdfInkSurfaceHandle } from './pdf-ink-surface.js';
import { pickInkPage, pointerToInk, randomAnnotationId, strokeToInk, zoomThrough, type ClippedRect, type NativeStrokeMessage } from './pdf-host-model.js';

/**
 * The Android PDF page (32-SS4, Milestone 979, PD-225, PD-226, PD-222). It runs the viewer core and the annotation tools of `@dude-devtools/savesphere-pdf/viewer` (the same code the web reader runs,
 * not a fork) in the locked-down `assets/savesphere-pdf` WebView and speaks `PDF_BRIDGE_PROTOCOL_VERSION` to native:
 *
 * - **Bytes.** The page reads the PDF by range from ONE intercepted URL (`PDF_BLOB_URL`, `?b=<begin>&e=<end inclusive>`), served by the native `WebViewClient` wrapper of `dude-devtools-pdf`; the length
 *   comes from `open` (`PDFDataRangeTransport`, because the interceptor cannot report it). pdf.js is injected (the legacy build) and its worker is a classic blob worker the entry makes.
 * - **Layer.** The `pdf-annotations` Yjs document travels as opaque base64 exactly like a note body (`layer-init`, `layer-updates`, `layer-update`): native stores it in the replica by `doc_id`.
 *   The tools start once both the document and the layer are open.
 * - **Ink.** The stylus's pen and marker strokes are the native wet layer (native takes a stylus that goes down inside the reported rect before the WebView sees it); a finger (when the finger toggle is on),
 *   the eraser and the lasso run on the page's own pointer events, exactly as on the web. The page reports the rect of the page under the pen (`ink-rect`, clipped to
 *   the visible area), receives the finished stroke as raw columns (`ink-stroke-columns`, CSS pixels relative to that rect), maps it into the page's ink space through the page's own matrix (rotation and
 *   zoom correct), packs it with the portable codec, commits it through the page's controller and acknowledges after two frames. Eraser and lasso run here on the page's pointer events.
 */

/** The origin of every update native sent, so nothing native sent is echoed back. */
const NATIVE_ORIGIN: object = { name: 'native-pdf-layer' };
const FLUSH_MS = 120;
const RANGE_CHUNK_BYTES = 256 * 1024;

export interface PdfHostOptions {
  /** The element the viewer fills. */
  readonly element: HTMLElement;
  readonly post: (frame: string) => void;
  /** The pdf.js module (the legacy build). */
  readonly pdfjs: PdfJsModule;
  /** A classic worker for pdf.js (a blob worker made from the bundled worker text); the host terminates it on `destroy`. */
  readonly createWorker: () => Worker;
  /** The byte source; defaults to `window.fetch`. Only `PDF_BLOB_URL` with a range query is ever requested. */
  readonly fetch?: typeof fetch;
  /** A test seam: the viewer factory (default `new PdfViewer`). */
  readonly createViewer?: (options: PdfViewerOptions) => PdfViewer;
  readonly randomBytes?: (count: number) => Uint8Array;
  readonly flushDelayMs?: number;
}

export interface PdfHost {
  receive(raw: unknown): void;
  /** Sends what is waiting of the layer now. */
  flush(): void;
  viewer(): PdfViewer | null;
  tools(): AnnotationTools | null;
  layer(): AnnotationLayer | null;
  inkToolState(): InkToolState;
  destroy(): void;
}

export const readyFrame = (): string => {
  const encoded = encodeToHost({ type: 'ready', protocol: PDF_BRIDGE_PROTOCOL_VERSION });
  return encoded.ok ? encoded.frame : '';
};

const INK_TOOL_OF: Partial<Record<AnnotationToolName, 'pen' | 'highlighter' | 'eraser' | 'lasso'>> = { pen: 'pen', marker: 'highlighter', eraser: 'eraser', lasso: 'lasso' };

export function createPdfHost(options: PdfHostOptions): PdfHost {
  const doc = options.element.ownerDocument;
  const win = doc.defaultView as Window & typeof globalThis;
  const fetchFn = options.fetch ?? win.fetch.bind(win);
  const randomBytes = options.randomBytes ?? ((count: number): Uint8Array => win.crypto.getRandomValues(new Uint8Array(count)));
  const newId = (): string => randomAnnotationId(randomBytes);
  const flushDelay = options.flushDelayMs ?? FLUSH_MS;

  let viewer: PdfViewer | null = null;
  let worker: Worker | null = null;
  let length = 0;
  let startPage = 0;
  let documentLoaded = false;
  let rangeFailed = false;
  let destroyed = false;
  let stopViewerEvents: Array<() => void> = [];

  // ---- Layer -------------------------------------------------------------------------------------------------------------------------------------
  let ydoc: Y.Doc | null = null;
  let layer: AnnotationLayer | null = null;
  let inkLayer: AnnotationLayer | null = null;
  let layerWritable = false;
  let seq = 0;
  let pending: Uint8Array[] = [];
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let layerLocked = false;

  // ---- Tools -------------------------------------------------------------------------------------------------------------------------------------
  const inkToolState = new InkToolState();
  const detachPen = inkToolState.penTracker.attach(doc);
  let toolState: AnnotationToolState | null = null;
  let tools: AnnotationTools | null = null;
  let stopTools: Array<() => void> = [];
  let lastNotice: string | null = null;
  let lastToolStateKey = '';
  const surfaces = new Map<number, PdfInkSurfaceHandle>();

  // ---- Ink rect ----------------------------------------------------------------------------------------------------------------------------------
  let hoveredPage: number | null = null;
  let rectQueued = false;
  let lastRectKey = '';
  /** The rect last reported for each page (native's stroke coordinates are relative to it). */
  const reportedRects = new Map<number, { x: number; y: number }>();
  const inkTimers = new Set<ReturnType<typeof setTimeout>>();

  const send = (message: ToHostMessage): void => {
    if (destroyed) return;
    const encoded = encodeToHost(message);
    if (encoded.ok) {
      try { options.post(encoded.frame); } catch { /* the WebView host is gone */ }
    }
  };
  const fail = (code: PdfBridgeError): void => send({ type: 'error', code });

  // ---- Theme -------------------------------------------------------------------------------------------------------------------------------------
  const applyTheme = (message: Extract<ToPdfMessage, { type: 'theme' }>): void => {
    const root = doc.documentElement;
    root.style.setProperty('--pdfv-focus', message.focus);
    root.style.setProperty('--pdfv-match', message.match);
    root.style.setProperty('--pdfv-match-current', message.matchCurrent);
    doc.body.style.background = message.background;
    doc.body.style.color = message.foreground;
  };

  // ---- Tool state --------------------------------------------------------------------------------------------------------------------------------
  const postToolState = (): void => {
    const current = toolState?.get();
    const context = { penSeen: current?.penSeen ?? inkToolState.get().penDetected, fingerOrMouse: current?.fingerOrMouse ?? inkToolState.get().drawWithFingerOrMouse, writable: current?.writable ?? false };
    const available: PdfBridgeTool[] = PDF_BRIDGE_TOOLS.filter(tool => tools !== null && toolAvailability(tool, context).enabled);
    if (!available.includes('select')) available.unshift('select');
    const state: PdfBridgeToolState = {
      tool: current?.tool ?? 'select',
      penSeen: context.penSeen,
      fingerOrMouse: context.fingerOrMouse,
      writable: context.writable,
      canUndo: tools?.canUndo ?? false,
      canRedo: tools?.canRedo ?? false,
      available,
      notice: (current?.notice ?? lastNotice)?.slice(0, 300) ?? null,
    };
    const key = JSON.stringify(state);
    if (key === lastToolStateKey) return;
    lastToolStateKey = key;
    send({ type: 'tool-state', state });
  };

  /** Ink mode for the native wet layer: a drawing tool (pen or marker) is chosen, the layer accepts writes and ink is allowed (a pen was seen, or the finger toggle is on). */
  const wetLayerActive = (): boolean => {
    const state = toolState?.get();
    if (state === undefined || tools === null) return false;
    return (state.tool === 'pen' || state.tool === 'marker') && state.writable && (state.penSeen || state.fingerOrMouse);
  };

  // ---- Ink rect ----------------------------------------------------------------------------------------------------------------------------------
  const view = (): { left: number; top: number; width: number; height: number } => {
    const scroller = viewer?.scrollElement;
    const rect = scroller?.getBoundingClientRect();
    return rect !== undefined && rect.width > 0 ? { left: rect.left, top: rect.top, width: rect.width, height: rect.height } : { left: 0, top: 0, width: win.innerWidth, height: win.innerHeight };
  };

  const reportRect = (): void => {
    rectQueued = false;
    if (destroyed) return;
    let key = 'off';
    let message: ToHostMessage | null = null;
    if (viewer !== null && wetLayerActive()) {
      const candidates = viewer.getRenderedPages().map(page => {
        const rect = page.element.getBoundingClientRect();
        return { pageIndex: page.pageIndex, rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height } };
      });
      const chosen = pickInkPage(candidates, view(), hoveredPage);
      const handle = chosen === null ? undefined : surfaces.get(chosen.pageIndex);
      const zoom = handle === undefined ? null : zoomThrough(handle.context.mapClientPoint);
      if (chosen !== null && zoom !== null) {
        const r: ClippedRect = chosen.rect;
        const scale = win.devicePixelRatio || 1;
        message = { type: 'ink-rect', pageIndex: chosen.pageIndex, visible: true, x: r.x, y: r.y, width: r.width, height: r.height, scale, zoom };
        key = JSON.stringify(message);
        reportedRects.set(chosen.pageIndex, { x: r.x, y: r.y });
      }
    }
    if (key === lastRectKey) return;
    lastRectKey = key;
    send(message ?? { type: 'ink-rect', pageIndex: 0, visible: false, x: 0, y: 0, width: 0, height: 0, scale: win.devicePixelRatio || 1, zoom: 1 });
  };
  const queueRect = (): void => {
    if (rectQueued || destroyed) return;
    rectQueued = true;
    if (typeof win.requestAnimationFrame === 'function') win.requestAnimationFrame(reportRect);
    else setTimeout(reportRect, 16);
  };
  const onPointer = (event: Event): void => {
    const e = event as PointerEvent;
    if (e.pointerType !== 'pen' || viewer === null) return;
    const at = viewer.clientToPage(e.clientX, e.clientY);
    if (at !== null && at.pageIndex !== hoveredPage) {
      hoveredPage = at.pageIndex;
      queueRect();
    }
  };
  doc.addEventListener('pointermove', onPointer, { capture: true, passive: true });
  doc.addEventListener('pointerdown', onPointer, { capture: true, passive: true });

  // ---- Layer sync --------------------------------------------------------------------------------------------------------------------------------
  const layerFail = (code: 'init-failed' | 'apply-failed' | 'update-too-large' | 'doc-too-large'): void => send({ type: 'layer-error', code });

  const emitUpdate = (update: Uint8Array): void => {
    const verdict = checkUpdateCeiling(update, DOC_UPDATE_CEILING_BYTES);
    if (!verdict.ok) return layerFail('update-too-large');
    send({ type: 'layer-update', seq: ++seq, updateBase64: bytesToBase64(update) });
  };
  const flush = (): void => {
    if (flushTimer !== null) clearTimeout(flushTimer);
    flushTimer = null;
    const batch = pending;
    pending = [];
    if (batch.length === 0) return;
    const merged = batch.length === 1 ? batch[0]! : Y.mergeUpdates(batch);
    // A merged batch over the frame ceiling falls back to the transactions it was made of.
    if (merged.byteLength <= DOC_UPDATE_CEILING_BYTES) emitUpdate(merged);
    else for (const update of batch) emitUpdate(update);
  };

  const closeLayer = (): void => {
    stopTools.forEach(stop => stop());
    stopTools = [];
    tools?.destroy();
    tools = null;
    toolState = null;
    surfaces.clear();
    if (flushTimer !== null) clearTimeout(flushTimer);
    flushTimer = null;
    pending = [];
    ydoc?.destroy();
    ydoc = null;
    layer = null;
    inkLayer = null;
    seq = 0;
    layerLocked = false;
  };

  const applyRemote = (updates: readonly string[]): boolean => {
    if (ydoc === null) {
      layerFail('apply-failed');
      return false;
    }
    for (const text of updates) {
      try {
        Y.applyUpdate(ydoc, bytesOf(text), NATIVE_ORIGIN);
      } catch {
        layerFail('apply-failed');
        return false;
      }
    }
    return true;
  };

  const openLayer = (message: Extract<ToPdfMessage, { type: 'layer-init' }>): void => {
    closeLayer();
    const next = new Y.Doc();
    try {
      if (message.stateBase64 !== '') Y.applyUpdate(next, bytesOf(message.stateBase64), NATIVE_ORIGIN);
    } catch {
      next.destroy();
      return layerFail('init-failed');
    }
    const size = checkStateCeiling(Y.encodeStateAsUpdate(next).byteLength, DOC_STATE_CEILING_BYTES);
    if (!size.ok) {
      next.destroy();
      return layerFail('doc-too-large');
    }
    ydoc = next;
    layerWritable = message.writable;
    layer = new AnnotationLayer(next, { origin: ANNOTATION_LOCAL_ORIGIN, newId });
    inkLayer = new AnnotationLayer(next, { origin: INK_LOCAL_ORIGIN, newId });
    next.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === NATIVE_ORIGIN || layerLocked) return;
      pending.push(update);
      if (flushTimer === null) flushTimer = setTimeout(flush, flushDelay);
    });
    maybeStartTools();
  };

  // ---- Tools -------------------------------------------------------------------------------------------------------------------------------------
  const maybeStartTools = (): void => {
    if (tools !== null || viewer === null || !documentLoaded || layer === null || inkLayer === null || destroyed) return;
    const state = new AnnotationToolState({ penSeen: inkToolState.get().penDetected, fingerOrMouse: inkToolState.get().drawWithFingerOrMouse, writable: layerWritable });
    toolState = state;
    const created = new AnnotationTools({
      viewer,
      layer,
      inkLayer,
      inkFactory: createPdfInkSurfaceFactory({
        toolState: inkToolState,
        newId,
        onError: () => { lastNotice = 'That ink change could not be saved.'; postToolState(); },
        onLimit: () => { lastNotice = 'This page reached its ink limit.'; postToolState(); },
        onSurface: handle => {
          surfaces.set(handle.pageIndex, handle);
          queueRect();
          return () => {
            if (surfaces.get(handle.pageIndex) === handle) surfaces.delete(handle.pageIndex);
            queueRect();
          };
        },
      }),
      inkOrigins: [INK_LOCAL_ORIGIN],
      state,
      onNotice: message => { lastNotice = message; postToolState(); },
    });
    tools = created;
    stopTools.push(
      inkToolState.subscribe((next, previous) => {
        if (next.penDetected && !previous.penDetected) {
          state.dispatch({ type: 'pen-seen' });
          send({ type: 'pen-detected' });
        }
        if (next.drawWithFingerOrMouse !== previous.drawWithFingerOrMouse) state.dispatch({ type: 'finger-or-mouse', on: next.drawWithFingerOrMouse });
        created.refreshInk();
        postToolState();
      }),
      state.subscribe((next, previous) => {
        if (next.tool !== previous.tool) {
          const ink = INK_TOOL_OF[next.tool];
          if (ink !== undefined) inkToolState.setTool(ink);
          lastNotice = null;
        }
        postToolState();
        queueRect();
      }),
      created.onChange(() => postToolState()),
    );
    postToolState();
    queueRect();
  };

  // ---- Viewer ------------------------------------------------------------------------------------------------------------------------------------
  const readRange = async (begin: number, end: number): Promise<Uint8Array> => {
    try {
      // The range travels in the query string: a custom `Range` header would make this a preflighted CORS request, which Android never passes to the interceptor.
      const response = await fetchFn(`${PDF_BLOB_URL}?b=${begin}&e=${end - 1}`, { cache: 'no-store', credentials: 'omit', redirect: 'error' });
      if (response.status !== 200 && response.status !== 206) throw new Error('range');
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength !== Math.min(end, length) - begin) throw new Error('range');
      return bytes;
    } catch (error) {
      if (!rangeFailed) {
        rangeFailed = true;
        fail('range-failed');
      }
      throw error;
    }
  };

  const outlineItems = async (): Promise<void> => {
    const current = viewer;
    if (current === null) return;
    let items: Array<{ title: string; pageIndex: number; depth: number }> = [];
    try {
      const rows = flattenOutline(await current.getOutline());
      for (const row of rows) {
        if (items.length >= PDF_OUTLINE_MAX_ITEMS) break;
        if (row.pageIndex === null || !Number.isInteger(row.pageIndex) || row.pageIndex < 0) continue;
        items.push({ title: row.title.replace(/\s+/g, ' ').trim().slice(0, PDF_OUTLINE_TITLE_CHARS), pageIndex: row.pageIndex, depth: Math.min(PDF_OUTLINE_MAX_DEPTH, Math.max(0, row.level)) });
      }
    } catch {
      items = [];
    }
    if (!destroyed && viewer === current) send({ type: 'outline', items });
  };

  const openDocument = (open: Extract<ToPdfMessage, { type: 'open' }>): void => {
    length = open.length;
    startPage = open.page ?? 0;
    documentLoaded = false;
    rangeFailed = false;
    if (viewer === null) {
      worker = options.createWorker();
      configurePdfWorker(options.pdfjs, { workerPort: worker });
      const viewerOptions: PdfViewerOptions = {
        container: options.element,
        pdfjs: options.pdfjs,
        label: 'PDF document',
        // Only an http or https address reaches the host, and the host asks before opening it.
        onLinkClick: url => send({ type: 'link-click', url }),
      };
      viewer = options.createViewer === undefined ? new PdfViewer(viewerOptions) : options.createViewer(viewerOptions);
      const v = viewer;
      stopViewerEvents = [
        v.on('documentloaded', ({ numPages }) => {
          documentLoaded = true;
          send({ type: 'document', numPages });
          if (startPage > 0 && startPage < numPages) v.scrollToPage(startPage);
          send({ type: 'page', pageIndex: v.currentPage, numPages });
          void outlineItems();
          maybeStartTools();
        }),
        v.on('pagechange', ({ pageIndex, numPages }) => { send({ type: 'page', pageIndex, numPages }); queueRect(); }),
        v.on('zoomchange', zoom => { send({ type: 'zoom', mode: zoom.mode, factor: zoom.factor }); queueRect(); }),
        v.on('rotationchange', ({ rotation }) => send({ type: 'rotation', rotation })),
        v.on('error', error => {
          // A failed range read is already reported as `range-failed`; pdf.js then fails with a generic error that adds nothing.
          if (rangeFailed && error.kind === 'unexpected') return;
          fail(error.kind);
        }),
        v.on('find', state => send({ type: 'find', query: state.query.slice(0, 200), count: state.count, current: state.current, searching: state.searching, truncated: state.truncated })),
        v.on('markerschange', ({ markers }) => send({
          type: 'markers',
          markers: markers.slice(0, 1000).map(m => ({ id: m.id.slice(0, 64), kind: m.kind, pageIndex: m.pageIndex, label: m.label.slice(0, PDF_MARKER_LABEL_CHARS) })),
        })),
        v.on('layoutchange', () => queueRect()),
        v.on('pagerender', () => queueRect()),
      ];
      v.scrollElement.addEventListener('scroll', queueRect, { passive: true });
      win.addEventListener('resize', queueRect);
      stopViewerEvents.push(() => { v.scrollElement.removeEventListener('scroll', queueRect); win.removeEventListener('resize', queueRect); });
    }
    void viewer.load({ range: { length, rangeChunkSize: RANGE_CHUNK_BYTES, readRange } });
  };

  // ---- Native ink --------------------------------------------------------------------------------------------------------------------------------
  const cancelInk = (pageIndex: number, strokeId: string, reason: 'palm' | 'gesture' | 'limit' | 'missing-block' | 'invalid' | 'read-only'): void => send({ type: 'ink-cancel', pageIndex, strokeId, reason });

  const afterFrames = (callback: () => void): void => {
    const frame = (next: () => void): void => {
      if (typeof win.requestAnimationFrame === 'function') win.requestAnimationFrame(() => next());
      else {
        const timer = setTimeout(() => { inkTimers.delete(timer); next(); }, 16);
        inkTimers.add(timer);
      }
    };
    frame(() => frame(callback));
  };

  const commitNativeStroke = (message: NativeStrokeMessage): void => {
    const { pageIndex, strokeId } = message;
    const state = toolState?.get();
    if (tools === null || state === undefined || !state.writable) return cancelInk(pageIndex, strokeId, 'read-only');
    const handle = surfaces.get(pageIndex);
    const origin = reportedRects.get(pageIndex);
    if (handle === undefined || origin === undefined) return cancelInk(pageIndex, strokeId, 'missing-block');
    const zoom = zoomThrough(handle.context.mapClientPoint);
    const mapped = zoom === null ? null : strokeToInk(message, origin, handle.context.mapClientPoint, zoom);
    if (mapped === null) return cancelInk(pageIndex, strokeId, 'invalid');
    let stroke: PlacedStroke;
    try {
      const bytes = packStrokeData({ tool: message.tool, brush: message.brush, size: mapped.size, startTime: message.startTime, points: mapped.points });
      if (bytes.byteLength > BRIDGE_INK_STROKE_MAX_BYTES) return cancelInk(pageIndex, strokeId, 'invalid');
      stroke = { id: strokeId, ...unpackStrokeData(bytes), color: message.color ?? 'auto' };
    } catch {
      return cancelInk(pageIndex, strokeId, 'invalid');
    }
    const result = handle.controller.commitStroke(stroke);
    if (result !== 'ok') return cancelInk(pageIndex, strokeId, result);
    afterFrames(() => send({ type: 'ink-ack', pageIndex, strokeId }));
    queueRect();
  };

  const nativePointer = (message: Extract<ToPdfMessage, { type: 'ink-pointer' }>): void => {
    const handle = surfaces.get(message.pageIndex);
    const origin = reportedRects.get(message.pageIndex);
    if (handle === undefined || origin === undefined) return;
    handle.controller.nativeEraser(message.phase, pointerToInk(origin, message.x, message.y, handle.context.mapClientPoint));
  };

  const applyInkStyle = (message: Extract<ToPdfMessage, { type: 'ink-style' }>): void => {
    const tool = message.brush === 'highlighter' ? 'highlighter' : 'pen';
    if (tool === 'pen') inkToolState.setBrush('pen', message.brush);
    inkToolState.setSize(tool, message.size);
    inkToolState.setColor(tool, message.color as Parameters<InkToolState['setColor']>[1]);
    queueRect();
  };

  // ---- Messages ----------------------------------------------------------------------------------------------------------------------------------
  const handle = (message: ToPdfMessage): void => {
    switch (message.type) {
      case 'open': return openDocument(message);
      case 'layer-init': return openLayer(message);
      case 'layer-updates': applyRemote(message.updates); return;
      case 'layer-state': applyRemote([message.stateBase64]); return;
      case 'layer-ack': return;
      case 'layer-writable':
        layerWritable = message.writable;
        toolState?.dispatch({ type: 'writable', writable: message.writable });
        postToolState();
        return;
      case 'layer-snapshot-request': {
        if (ydoc === null) return;
        flush();
        const state = Y.encodeStateAsUpdate(ydoc);
        if (!checkStateCeiling(state.byteLength, DOC_STATE_CEILING_BYTES).ok) return layerFail('doc-too-large');
        send({ type: 'layer-snapshot', stateBase64: bytesToBase64(state) });
        return;
      }
      case 'tool':
        if (tools === null) return postToolState();
        tools.chooseTool(message.tool);
        postToolState();
        return;
      case 'color': toolState?.dispatch({ type: 'color', group: message.group, color: message.color }); return;
      case 'ink-style': return applyInkStyle(message);
      case 'finger-or-mouse': inkToolState.setDrawWithFingerOrMouse(message.on); return;
      case 'command':
        if (tools === null) return;
        if (message.command === 'undo') tools.undo();
        else if (message.command === 'redo') tools.redo();
        else if (message.command === 'delete-selection') tools.deleteSelection();
        else toolState?.dispatch({ type: 'escape' });
        return;
      case 'go-to-page': viewer?.scrollToPage(message.pageIndex); return;
      case 'zoom':
        if (viewer === null) return;
        if (message.action === 'in') viewer.zoomIn();
        else if (message.action === 'out') viewer.zoomOut();
        else if (message.action === 'fit-width') viewer.fitWidth();
        else if (message.action === 'fit-page') viewer.fitPage();
        else if (message.factor !== undefined) viewer.setZoom(message.factor);
        return;
      case 'rotate': viewer?.rotateBy(message.degrees); return;
      case 'find':
        if (viewer === null) return;
        if (message.action === 'query') viewer.find(message.query ?? '');
        else if (message.action === 'next') viewer.findNext();
        else if (message.action === 'previous') viewer.findPrevious();
        else viewer.findClear();
        return;
      case 'theme': return applyTheme(message);
      case 'ink-stroke-columns': return commitNativeStroke(message);
      case 'ink-pointer': return nativePointer(message);
      case 'ink-cancel': return;
    }
  };

  return {
    receive(raw) {
      if (destroyed) return;
      const parsed = parseToPdf(raw);
      if (!parsed.ok) return fail(parsed.reason === 'unsupported-version' ? 'bad-version' : 'bad-frame');
      try {
        handle(parsed.message);
      } catch {
        fail('unexpected');
      }
    },
    flush,
    viewer: () => viewer,
    tools: () => tools,
    layer: () => layer,
    inkToolState: () => inkToolState,
    destroy() {
      if (destroyed) return;
      flush();
      destroyed = true;
      doc.removeEventListener('pointermove', onPointer, { capture: true });
      doc.removeEventListener('pointerdown', onPointer, { capture: true });
      for (const timer of inkTimers) clearTimeout(timer);
      inkTimers.clear();
      stopViewerEvents.forEach(stop => stop());
      stopViewerEvents = [];
      closeLayer();
      detachPen();
      viewer?.destroy();
      viewer = null;
      worker?.terminate();
      worker = null;
    },
  };
}
