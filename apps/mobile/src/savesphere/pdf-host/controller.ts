import {
  BRIDGE_UPDATE_CEILING_BYTES, BRIDGE_STATE_CEILING_BYTES, BRIDGE_MAX_BATCH_UPDATES, PDF_BRIDGE_PROTOCOL_VERSION, base64ToBytes, bytesToBase64, encodeToPdf, parseToHost,
  type PdfBridgeError, type PdfBridgeMarker, type PdfBridgeOutlineItem, type PdfBridgeToolState, type PdfBridgeZoomMode, type ToHostMessage, type ToPdfMessage,
} from '@dude-devtools/savesphere/bridge/index';
import type { MobileReplica } from '../replica';
import { eraserMessages, strokeColumnsMessage, type InkNativeHandoff, type InkRect, type NativeEraserEvent, type NativeStrokeEvent } from '../editor-host/controller';
import { drawsInk, paletteToolSettings, wetStyle, type InkToolSettings, type PaletteState, type WetStyle } from '../editor-host/ink-palette';
import { LAYER_NOTES, PDF_HOST_SENTENCES, sentenceForError, type LayerNoteCode } from './errors';
import type { PdfSource } from './source';

/**
 * The native half of the Android PDF viewer bridge (32-SS4, Milestone 979, PD-225, PD-226). The viewer runs in the bundled WebView (`assets/savesphere-pdf`); Hermes never runs Yjs or pdf.js, so this
 * controller is the page's storage and its view state: it speaks the versioned frames of `@dude-devtools/savesphere/bridge` (`pdf-bridge`, protocol 1), keeps every Yjs byte opaque and talks only to the
 * replica. It is pure (no React Native import): the component supplies `post` (the WebView `postMessage`) and a node spec supplies fakes.
 *
 * - `ready` -> the theme, `open` (the file's length: the page reads the bytes by range from the native server) and the annotation layer.
 * - **The layer** is the `pdf-annotations` document of this attachment (`source.docId`), stored in the replica by doc id exactly like a note body. When the replica has no row for it yet, the Hub is asked
 *   to register it (`ensureAnnotationLayer`) and its state is pulled (`getDoc` + `applyDocSnapshot`); offline with no row the PDF opens READ-ONLY with a calm note (Milestone 988 owns the passes derived from layers).
 *   `layer-update` -> `appendLocalUpdate` -> `layer-ack`; an update over 256 KiB or one the store refuses is not stored, the layer goes read-only and the note says so (no half-applied state is kept).
 *   Sync that stores more updates (`onChange` doc event) reaches the page as `layer-updates`, never echoing its own (`own` fingerprints and `known` op ids, as the editor controller).
 * - **Ink**: `ink-rect` (the page under the pen, in the WebView's CSS px) becomes the native `inkRect`; the wet layer is enabled only while the layer is writable, a drawing tool is chosen and the page
 *   reported a visible rect. The native brush width is the tool width in ink units times the page's zoom (CSS px), the pixel ratio the device's; the page divides it back. A finished stroke goes to the page once
 *   as `ink-stroke-columns` with its `pageIndex`; the page's `ink-ack` becomes the native `ack`, its `ink-cancel` the native `cancel`.
 */

export type PdfLayerState = 'none' | 'loading' | 'ready' | 'view-only';

export interface PdfHostState {
  /** `waiting`: the page has not said `ready`. `open`: the page was told to open the document. `unavailable`: the viewer cannot be used (`message` says why). */
  readonly phase: 'waiting' | 'open' | 'unavailable';
  readonly message: string | null;
  readonly numPages: number;
  readonly page: number;
  readonly zoom: { readonly mode: PdfBridgeZoomMode; readonly factor: number } | null;
  readonly rotation: number;
  readonly find: { readonly query: string; readonly count: number; readonly current: number; readonly searching: boolean; readonly truncated: boolean } | null;
  readonly outline: readonly PdfBridgeOutlineItem[];
  readonly markers: readonly PdfBridgeMarker[];
  readonly tools: PdfBridgeToolState | null;
  readonly layer: PdfLayerState;
  /** A calm sentence about the layer or a refused change (null: nothing to say). */
  readonly layerNote: string | null;
  /** A web link the reader tapped: shown with its address, opened only on a second, explicit tap. */
  readonly pendingLink: string | null;
}

export interface PdfInkState {
  readonly enabled: boolean;
  readonly rect: InkRect | null;
  /** The native `pixelRatio`: the device pixel ratio the page reported. */
  readonly scale: number | null;
  readonly pageIndex: number | null;
  readonly wet: WetStyle | null;
  readonly inking: boolean;
}

export type PdfHostReplica = Pick<MobileReplica, 'materializeDoc' | 'appendLocalUpdate' | 'applyDocSnapshot' | 'onChange'>;

/** The two Hub calls the layer needs on first open; null while there is no Hub session (offline). */
export interface PdfLayerHub {
  ensureAnnotationLayer(itemId: string, attachmentId: string): Promise<{ readonly docId: string }>;
  getDoc(itemId: string, docId: string): Promise<{ readonly state: string; readonly seq: number; readonly bytes: number }>;
}

export interface PdfHostControllerOptions {
  readonly replica: PdfHostReplica;
  readonly source: PdfSource;
  readonly hub: () => PdfLayerHub | null;
  readonly post: (frame: string) => void;
  readonly ink?: InkNativeHandoff;
  readonly foregroundHex?: () => string;
  /** Page colours for the area around the paper (`#rrggbb`). */
  readonly theme: () => { readonly background: string; readonly foreground: string; readonly focus: string; readonly match: string; readonly matchCurrent: string };
  readonly onState?: (state: PdfHostState) => void;
  readonly inkAckTimeoutMs?: number;
}

export interface PdfHostController {
  state(): PdfHostState;
  ink(): PdfInkState;
  subscribe(listener: (state: PdfHostState) => void): () => void;
  subscribeInk(listener: (state: PdfInkState) => void): () => void;
  /** Feeds one frame from the WebView. */
  receive(raw: unknown): Promise<void>;
  /** The WebView failed (`error`, `render-process-gone`, `asset-load-failed`) or the native byte server could not be attached (`attach-failed`). */
  webViewFailed(reason: 'error' | 'render-process-gone' | 'asset-load-failed' | 'attach-failed'): void;
  /** The palette's choice reaches the page (tool, brush, width, colour) and the wet layer. */
  setPalette(palette: PaletteState): void;
  setTextTool(tool: 'select' | 'highlight' | 'underline' | 'strikeout' | 'note' | 'textbox'): void;
  setFingerOrMouse(on: boolean): void;
  command(command: 'undo' | 'redo' | 'delete-selection' | 'escape'): void;
  goToPage(pageIndex: number): void;
  zoom(action: 'in' | 'out' | 'fit-width' | 'fit-page'): void;
  rotate(degrees: 90 | -90): void;
  find(action: 'query' | 'next' | 'previous' | 'clear', query?: string): void;
  dismissLink(): void;
  nativeStrokeFinished(event: NativeStrokeEvent): void;
  nativeStrokeCancelled(strokeId: unknown): void;
  nativeEraserGesture(event: NativeEraserEvent): void;
  /** Asks the page for the layer's full state and waits for it (the screen is closing); false when nothing answered in time. */
  flush(timeoutMs?: number): Promise<boolean>;
  dispose(): void;
}

const BATCH_BYTES = 1024 * 1024;
const OWN_FINGERPRINTS = 4000;

/** Length plus two 32-bit hashes: enough to recognise the numbered copy of an update this device wrote, without keeping its bytes. */
function fingerprint(bytes: Uint8Array): string {
  let a = 0x811c9dc5;
  let b = 5381;
  for (let i = 0; i < bytes.length; i++) {
    a = Math.imul(a ^ bytes[i]!, 0x01000193) >>> 0;
    b = (Math.imul(b, 33) + bytes[i]!) >>> 0;
  }
  return `${bytes.length}:${a.toString(16)}:${b.toString(16)}`;
}

const NO_INK: PdfInkState = { enabled: false, rect: null, scale: null, pageIndex: null, wet: null, inking: false };

/** The page's tool word for the palette (`select` while ink mode is off). The palette's `highlighter` is the page's `marker`. */
export function pdfToolOfPalette(palette: PaletteState): 'select' | 'pen' | 'marker' | 'eraser' | 'lasso' {
  if (!palette.active) return 'select';
  return palette.tool === 'highlighter' ? 'marker' : palette.tool;
}

const shallowEqual = (a: object | null, b: object | null): boolean => {
  if (a === b) return true;
  if (a === null || b === null) return false;
  const ka = Object.keys(a) as string[];
  return ka.length === Object.keys(b).length && ka.every(key => (a as Record<string, unknown>)[key] === (b as Record<string, unknown>)[key]);
};

export function createPdfHostController(options: PdfHostControllerOptions): PdfHostController {
  const { replica, source } = options;
  const listeners = new Set<(state: PdfHostState) => void>();
  const inkListeners = new Set<(state: PdfInkState) => void>();
  let current: PdfHostState = {
    phase: 'waiting', message: null, numPages: 0, page: 0, zoom: null, rotation: 0, find: null, outline: [], markers: [], tools: null, layer: 'none', layerNote: null, pendingLink: null,
  };
  let disposed = false;
  let writable = false;
  let layerOpen = false;
  let appliedSeq = 0;
  let known = new Set<string>();
  const own = new Set<string>();
  let queue: Promise<void> = Promise.resolve();
  let syncQueued = false;
  let waiters: Array<(answered: boolean) => void> = [];
  const doc = { itemId: source.itemId, docId: source.docId } as const;
  // Ink.
  let inkRect: { readonly pageIndex: number; readonly rect: InkRect; readonly scale: number; readonly zoom: number } | null = null;
  let palette: PaletteState | null = null;
  let inkState: PdfInkState = NO_INK;
  const forwarded = new Map<string, { readonly pageIndex: number; readonly timer: ReturnType<typeof setTimeout> | null }>();

  const inkSettings = (): InkToolSettings | null => (palette === null ? null : paletteToolSettings(palette));

  const computeInk = (): PdfInkState => {
    const settings = inkSettings();
    const toolState = current.tools;
    const inking = options.ink !== undefined && writable && current.phase === 'open' && settings?.active === true;
    const wetBase = settings === null ? null : wetStyle(settings, options.foregroundHex?.() ?? '#000000');
    const zoom = inkRect?.zoom ?? 1;
    // The wet width is the tool width in ink units times the page's zoom: native draws in CSS px, the page divides it back.
    const wet = wetBase === null ? null : { ...wetBase, size: Math.min(256, Math.max(0.1, wetBase.size * zoom)) };
    const tool = toolState?.tool;
    const next: PdfInkState = {
      enabled: inking && settings !== null && drawsInk(settings.tool) && (tool === 'pen' || tool === 'marker') && inkRect !== null,
      rect: inkRect?.rect ?? null, scale: inkRect?.scale ?? null, pageIndex: inkRect?.pageIndex ?? null, wet, inking,
    };
    const same = (Object.keys(next) as Array<keyof PdfInkState>).every(key => (key === 'rect' || key === 'wet') ? shallowEqual(next[key], inkState[key]) : next[key] === inkState[key]);
    return same ? inkState : next;
  };
  const refreshInk = (): void => {
    if (disposed) return;
    const next = computeInk();
    if (next === inkState) return;
    inkState = next;
    for (const listener of inkListeners) { try { listener(next); } catch { /* a listener never breaks the controller */ } }
  };
  const dropForwarded = (): void => {
    for (const [id, entry] of forwarded) {
      if (entry.timer !== null) clearTimeout(entry.timer);
      try { options.ink?.cancel(id); } catch { /* the native side already forgot it */ }
    }
    forwarded.clear();
  };

  const setState = (patch: Partial<PdfHostState>): void => {
    const next = { ...current, ...patch };
    if ((Object.keys(next) as Array<keyof PdfHostState>).every(key => next[key] === current[key])) return;
    current = next;
    if (current.phase !== 'open') { inkRect = null; dropForwarded(); }
    refreshInk();
    for (const listener of listeners) { try { listener(current); } catch { /* a listener never breaks the controller */ } }
    options.onState?.(current);
  };

  const enqueue = (work: () => Promise<void>): Promise<void> => {
    const run = queue.then(() => (disposed ? undefined : work()));
    queue = run.catch(() => undefined);
    return run.catch(() => undefined);
  };

  const send = (message: ToPdfMessage): boolean => {
    if (disposed) return false;
    const encoded = encodeToPdf(message);
    if (!encoded.ok) return false;
    try { options.post(encoded.frame); } catch { return false; }
    return true;
  };

  const unavailable = (message: string): void => setState({ phase: 'unavailable', message });
  const note = (code: LayerNoteCode): void => setState({ layerNote: LAYER_NOTES[code] });

  /** A refused change: the layer and the stored layer differ, so annotating stops until the PDF is opened again. */
  const block = (code: LayerNoteCode): void => {
    writable = false;
    setState({ layer: 'view-only', layerNote: LAYER_NOTES[code] });
    send({ type: 'layer-writable', writable: false });
    refreshInk();
  };

  const sendUpdates = (parts: readonly Uint8Array[]): boolean => {
    let batch: Uint8Array[] = [];
    let size = 0;
    const flush = (): boolean => {
      if (batch.length === 0) return true;
      const ok = send({ type: 'layer-updates', updates: batch.map(bytesToBase64) });
      batch = [];
      size = 0;
      return ok;
    };
    for (const part of parts) {
      if (part.byteLength === 0) continue;
      if (part.byteLength > BRIDGE_UPDATE_CEILING_BYTES) return false;
      if (batch.length >= BRIDGE_MAX_BATCH_UPDATES || size + part.byteLength > BATCH_BYTES) { if (!flush()) return false; }
      batch.push(part);
      size += part.byteLength;
    }
    return flush();
  };

  /** The layer's stored state: from the replica, else registered with the Hub and pulled. `null`: nothing can be shown (offline with no row). */
  const loadLayer = async () => {
    let stored = await replica.materializeDoc(doc);
    if (stored === null) {
      const hub = options.hub();
      if (hub === null) return null;
      try {
        const layer = await hub.ensureAnnotationLayer(source.itemId, source.attachmentId);
        if (layer.docId !== source.docId) return null;
        const state = await hub.getDoc(source.itemId, source.docId);
        if (state.bytes > BRIDGE_STATE_CEILING_BYTES) { note('doc-too-large'); return null; }
        await replica.applyDocSnapshot(doc, base64ToBytes(state.state), state.seq);
        stored = await replica.materializeDoc(doc);
      } catch {
        return null;
      }
    }
    return stored;
  };

  const openLayer = async (): Promise<void> => {
    layerOpen = false;
    setState({ layer: 'loading', layerNote: null });
    const stored = await loadLayer();
    if (disposed) return;
    if (stored === null) {
      writable = false;
      return setState({ layer: 'view-only', layerNote: current.layerNote ?? LAYER_NOTES['needs-connection'] });
    }
    if (stored.snapshot !== null && stored.snapshot.byteLength > BRIDGE_STATE_CEILING_BYTES) {
      writable = false;
      return setState({ layer: 'view-only', layerNote: LAYER_NOTES['doc-too-large'] });
    }
    writable = !source.trashed;
    appliedSeq = stored.lastSeq;
    known = new Set(stored.pending.map(p => p.opId));
    const parts = [...stored.updates.map(u => u.bytes), ...stored.pending.map(p => p.bytes)];
    const sent = send({ type: 'layer-init', docId: source.docId, writable, stateBase64: stored.snapshot === null ? '' : bytesToBase64(stored.snapshot) }) && sendUpdates(parts);
    if (!sent) {
      writable = false;
      return setState({ layer: 'view-only', layerNote: LAYER_NOTES['init-failed'] });
    }
    layerOpen = true;
    setState({ layer: writable ? 'ready' : 'view-only', layerNote: writable ? null : LAYER_NOTES['read-only'] });
  };

  /** Hands the page what sync stored since it last looked. */
  const syncRemote = async (): Promise<void> => {
    syncQueued = false;
    if (!layerOpen || current.phase === 'unavailable') return;
    const stored = await replica.materializeDoc(doc);
    if (stored === null) return;
    if (stored.snapshot !== null && stored.baseSeq > appliedSeq) {
      if (stored.snapshot.byteLength > BRIDGE_STATE_CEILING_BYTES) return block('doc-too-large');
      if (!send({ type: 'layer-state', stateBase64: bytesToBase64(stored.snapshot) })) return;
      appliedSeq = stored.baseSeq;
    }
    const fresh = stored.updates.filter(u => u.seq > appliedSeq);
    const foreign = fresh.filter(u => !own.has(fingerprint(u.bytes)));
    const unseenPending = stored.pending.filter(p => !known.has(p.opId));
    if (fresh.length > 0) appliedSeq = fresh[fresh.length - 1]!.seq;
    for (const p of unseenPending) known.add(p.opId);
    if (foreign.length > 0 || unseenPending.length > 0) sendUpdates([...foreign.map(u => u.bytes), ...unseenPending.map(p => p.bytes)]);
  };

  const unsubscribe = replica.onChange(change => {
    if (disposed || !layerOpen) return;
    if (change.kind !== 'doc' || (change as { docId?: string }).docId !== source.docId) return;
    if (syncQueued) return;
    syncQueued = true;
    void enqueue(syncRemote);
  });

  const onLayerUpdate = async (message: Extract<ToHostMessage, { type: 'layer-update' }>): Promise<void> => {
    if (!layerOpen) return;
    if (!writable) return note('read-only');
    let bytes: Uint8Array;
    try { bytes = base64ToBytes(message.updateBase64); } catch { return block('apply-failed'); }
    try {
      own.add(fingerprint(bytes));
      if (own.size > OWN_FINGERPRINTS) own.delete(own.values().next().value as string);
      const result = await replica.appendLocalUpdate(doc, bytes);
      known.add(result.opId);
      send({ type: 'layer-ack', seq: message.seq });
    } catch (error) {
      own.delete(fingerprint(bytes));
      const code = (error as { code?: unknown } | null)?.code;
      block(code === 'update-too-large' ? 'update-too-large' : code === 'doc-too-large' ? 'doc-too-large' : 'save-failed');
    }
  };

  const onInkRect = (message: Extract<ToHostMessage, { type: 'ink-rect' }>): void => {
    if (current.phase !== 'open' || !writable || options.ink === undefined) return;
    inkRect = message.visible && message.width > 0 && message.height > 0
      ? { pageIndex: message.pageIndex, rect: { x: message.x, y: message.y, width: message.width, height: message.height }, scale: message.scale, zoom: message.zoom }
      : null;
    refreshInk();
  };

  const onInkAck = (message: Extract<ToHostMessage, { type: 'ink-ack' | 'ink-cancel' }>): void => {
    const entry = forwarded.get(message.strokeId);
    if (entry === undefined || entry.pageIndex !== message.pageIndex) return;
    if (entry.timer !== null) clearTimeout(entry.timer);
    forwarded.delete(message.strokeId);
    try { if (message.type === 'ink-ack') options.ink?.ack(message.strokeId); else options.ink?.cancel(message.strokeId); } catch { /* the wet copy is already gone */ }
  };

  const handle = async (message: ToHostMessage): Promise<void> => {
    switch (message.type) {
      case 'ready': {
        if (message.protocol !== PDF_BRIDGE_PROTOCOL_VERSION) return unavailable(PDF_HOST_SENTENCES['bad-version']);
        // A reloaded page has forgotten everything: start from the top.
        inkRect = null;
        dropForwarded();
        send({ type: 'theme', ...options.theme() });
        setState({ phase: 'open', message: null, numPages: 0, page: 0, outline: [], markers: [], tools: null, find: null });
        if (!send({ type: 'open', length: source.length })) return unavailable(PDF_HOST_SENTENCES['bad-frame']);
        await openLayer();
        if (palette !== null) pushPalette();
        return;
      }
      case 'document': return setState({ numPages: message.numPages });
      case 'page': return setState({ page: message.pageIndex, numPages: message.numPages });
      case 'zoom': return setState({ zoom: { mode: message.mode, factor: message.factor } });
      case 'rotation': return setState({ rotation: message.rotation });
      case 'find': return setState({ find: { query: message.query, count: message.count, current: message.current, searching: message.searching, truncated: message.truncated } });
      case 'outline': return setState({ outline: message.items });
      case 'markers': return setState({ markers: message.markers });
      case 'tool-state': return setState({ tools: message.state, layerNote: message.state.notice ?? (current.layer === 'view-only' ? current.layerNote : null) });
      case 'pen-detected': return;
      case 'link-click': return setState({ pendingLink: message.url });
      case 'error': {
        const code: PdfBridgeError = message.code;
        // A frame the page could not read is not the end of the document; everything else is.
        if (code === 'bad-frame') return setState({ layerNote: sentenceForError(code) });
        return unavailable(sentenceForError(code));
      }
      case 'layer-update': return onLayerUpdate(message);
      case 'layer-snapshot': {
        for (const resolve of waiters) resolve(true);
        waiters = [];
        return;
      }
      case 'layer-error': {
        if (message.code === 'update-too-large' || message.code === 'doc-too-large') return block(message.code);
        return block(message.code === 'init-failed' ? 'init-failed' : 'apply-failed');
      }
      case 'ink-rect': return onInkRect(message);
      case 'ink-ack':
      case 'ink-cancel': return onInkAck(message);
    }
  };

  const pushPalette = (): void => {
    if (palette === null || current.phase !== 'open') return;
    const settings = paletteToolSettings(palette);
    if (settings.active && drawsInk(settings.tool)) send({ type: 'ink-style', brush: settings.brush, size: settings.size, color: settings.color });
    send({ type: 'tool', tool: pdfToolOfPalette(palette) });
  };

  const toPageMessage = (message: NonNullable<ReturnType<typeof strokeColumnsMessage>>, pageIndex: number): ToPdfMessage | null => {
    if (message.type !== 'ink-stroke-columns') return null;
    const { blockId: _unused, ...rest } = message;
    return { ...rest, pageIndex } as ToPdfMessage;
  };

  const controller: PdfHostController = {
    state: () => current,
    ink: () => inkState,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    subscribeInk(listener) { inkListeners.add(listener); return () => { inkListeners.delete(listener); }; },
    async receive(raw) {
      if (disposed) return;
      const parsed = parseToHost(raw);
      if (!parsed.ok) {
        // A frame this app cannot read is ignored (the page is trusted code, but a hostile PDF could shape what it echoes); a wrong protocol makes the viewer unavailable.
        if (parsed.reason === 'unsupported-version') unavailable(PDF_HOST_SENTENCES['bad-version']);
        return;
      }
      await enqueue(() => handle(parsed.message));
    },
    webViewFailed(reason) {
      if (disposed) return;
      unavailable(reason === 'asset-load-failed' ? PDF_HOST_SENTENCES['asset-load-failed'] : reason === 'attach-failed' ? PDF_HOST_SENTENCES['range-failed'] : PDF_HOST_SENTENCES['render-process-gone']);
    },
    setPalette(next) {
      palette = next;
      pushPalette();
      refreshInk();
    },
    setTextTool(tool) {
      if (palette !== null && palette.active) palette = { ...palette, active: false };
      send({ type: 'tool', tool });
      refreshInk();
    },
    setFingerOrMouse(on) { send({ type: 'finger-or-mouse', on }); },
    command(command) { send({ type: 'command', command }); },
    goToPage(pageIndex) { if (Number.isInteger(pageIndex) && pageIndex >= 0) send({ type: 'go-to-page', pageIndex }); },
    zoom(action) { send({ type: 'zoom', action }); },
    rotate(degrees) { send({ type: 'rotate', degrees }); },
    find(action, query) { send(action === 'query' ? { type: 'find', action, query: query ?? '' } : { type: 'find', action }); },
    dismissLink() { setState({ pendingLink: null }); },
    nativeStrokeFinished(event) {
      if (disposed) return;
      const strokeId = typeof event.strokeId === 'string' && event.strokeId.length > 0 && event.strokeId.length <= 128 ? event.strokeId : null;
      if (strokeId === null || forwarded.has(strokeId)) return;
      const target = inkRect;
      const base = target !== null && current.phase === 'open' && writable ? strokeColumnsMessage('pdf', strokeId, event, options.foregroundHex, inkSettings()) : null;
      const message = base === null || target === null ? null : toPageMessage(base, target.pageIndex);
      if (message === null || !send(message)) {
        try { options.ink?.cancel(strokeId); } catch { /* the wet copy is already gone */ }
        return;
      }
      const timeout = options.inkAckTimeoutMs ?? 5000;
      const timer = timeout > 0 ? setTimeout(() => {
        if (!forwarded.delete(strokeId)) return;
        try { options.ink?.cancel(strokeId); } catch { /* already gone */ }
      }, timeout) : null;
      forwarded.set(strokeId, { pageIndex: target!.pageIndex, timer });
    },
    nativeStrokeCancelled(strokeId) {
      if (typeof strokeId !== 'string') return;
      const entry = forwarded.get(strokeId);
      if (entry === undefined) return;
      if (entry.timer !== null) clearTimeout(entry.timer);
      forwarded.delete(strokeId);
    },
    nativeEraserGesture(event) {
      if (disposed || current.phase !== 'open' || !writable || inkRect === null) return;
      for (const message of eraserMessages('pdf', event)) {
        if (message.type === 'ink-pointer') {
          const { blockId: _unused, ...rest } = message;
          send({ ...rest, pageIndex: inkRect.pageIndex } as ToPdfMessage);
        }
      }
    },
    async flush(timeoutMs = 1500) {
      if (disposed || !layerOpen || !writable) return true;
      const answered = new Promise<boolean>(resolve => {
        waiters.push(resolve);
        setTimeout(() => resolve(false), timeoutMs);
      });
      if (!send({ type: 'layer-snapshot-request' })) return false;
      return answered;
    },
    dispose() {
      disposed = true;
      dropForwarded();
      unsubscribe();
      for (const resolve of waiters) resolve(false);
      waiters = [];
      listeners.clear();
      inkListeners.clear();
    },
  };
  return controller;
}
