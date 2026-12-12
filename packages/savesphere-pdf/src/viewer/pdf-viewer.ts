/**
 * `PdfViewer` (32-SS4, Milestone 977, PD-225, PD-226): the framework-free PDF viewer every client uses. The host imports pdf.js (and chooses the build and the worker) and passes the module in;
 * this class owns the DOM inside one container element.
 *
 * - **Virtualization.** From `scrollTop` over prefix sums of the page heights (`PageLayoutIndex`); only the visible pages and `overscanPages` either side are in the DOM, each as a page element
 *   holding the canvas, the text layer, the link layer and an overlay. Never `IntersectionObserver` (Milestone 965).
 * - **Rendering.** HiDPI canvas capped by `maxCanvasPixels`, every render task cancelled when a page leaves, the zoom or the rotation changes, or the viewer is destroyed.
 * - **Text layer.** pdf.js `TextLayer`, rotated by the viewer (pdf.js lays it out unrotated), inside a page element that defines `--total-scale-factor`, `--scale-factor` and `--scale-round-x/y`.
 * - **Rotation** is the viewer's: the PDF is never touched, and quads stay in user space (`coordinates.ts`).
 * - **Hostile input.** Hardened `getDocument` options (`session.ts`), failures mapped to a closed set of sentences, links only through `onLinkClick` and only http(s), no scripting.
 * - **For the annotation tools (Milestone 978).** `getPageOverlay`, `pagerender`/`pageunrender`, `pageToViewport`/`viewportToPage`, `getPageText`, `selectionToAnchors` and `setAnnotationMarkers`.
 */
import type { Anchor } from '../types.js';
import { CSS_UNITS, normalizeRotation, pageTransform, pageToViewport, viewportSize, viewportToPage, type PageGeometry, type PageTransform, type Point } from './coordinates.js';
import { mapPdfError, type PdfViewerError } from './errors.js';
import { EMPTY_FIND_STATE, FindController, spanToItemRanges, type FindMatch, type FindState, type PageTextIndex } from './find.js';
import { normalizeMarkers, safeHttpUrl, type AnnotationMarker, type DestinationTarget, type OutlineNode } from './outline.js';
import { anchorsFromSelection, type SelectionPage } from './selection.js';
import { PdfDocumentSession, PdfOpenError } from './session.js';
import { adoptViewerStyles } from './styles.js';
import { ThumbnailQueue } from './thumbnails.js';
import type { PageRenderEvent, PdfDocumentProxy, PdfPageProxy, PdfSource, PdfViewerEventName, PdfViewerEvents, PdfViewerOptions, ViewerPhase, ZoomState } from './types.js';
import { PageLayoutIndex, clampZoom, fitZoom, stepZoom } from './virtualization.js';

const PADDING_PX = 8;
const GAP_PX = 8;
const DEFAULT_MAX_CANVAS_PIXELS = 16_777_216;
const RENDER_DEBOUNCE_MS = 100;
const MAX_LINKS_PER_PAGE = 2_000;
const FALLBACK_GEOMETRY: PageGeometry = { view: [0, 0, 612, 792], rotate: 0 };

interface Content {
  key: string;
  wrapper: HTMLElement;
  canvas: HTMLCanvasElement;
  textEl: HTMLElement;
  linksEl: HTMLElement;
  overlay: HTMLElement;
  transform: PageTransform;
  renderTask: { cancel(): void } | null;
  textLayer: { cancel(): void; textDivs: HTMLElement[] } | null;
  textIndex: PageTextIndex | null;
  done: boolean;
  cancelled: boolean;
  highlighted: Set<number>;
  releaseSelecting: () => void;
}

interface PageView {
  index: number;
  el: HTMLElement;
  content: Content | null;
  /** The rendering still being drawn while `content` stays on screen. */
  pending: Content | null;
}

type Listener = (payload: never) => void;

export class PdfViewer {
  private readonly doc: Document;
  private readonly win: Window & typeof globalThis;
  private readonly root: HTMLElement;
  private readonly scroller: HTMLElement;
  private readonly pagesEl: HTMLElement;
  private readonly listeners = new Map<string, Set<Listener>>();
  private readonly views = new Map<number, PageView>();
  private readonly thumbnails: ThumbnailQueue;

  private session: PdfDocumentSession | null = null;
  private layout: PageLayoutIndex | null = null;
  private geometries: (PageGeometry | undefined)[] = [];
  private defaultGeometry: PageGeometry = FALLBACK_GEOMETRY;
  private maxPageWidth = 0;
  private zoomState: ZoomState = { mode: 'fit-width', factor: 1 };
  private rotationValue = 0;
  private phaseValue: ViewerPhase = 'idle';
  private errorValue: PdfViewerError | null = null;
  private currentPageValue = 0;
  private loadRun = 0;
  private destroyed = false;
  private rafScroll = 0;
  private renderTimer: ReturnType<typeof setTimeout> | undefined;
  private resizeObserver: ResizeObserver | null = null;
  private finder: FindController | null = null;
  private findStateValue: FindState = EMPTY_FIND_STATE;
  private findByPage = new Map<number, { match: FindMatch; ordinal: number }[]>();
  private revealedOrdinal = -2;
  private pendingReveal: number | null = null;
  private markers: AnnotationMarker[] = [];
  private sizePrefetchTimer: ReturnType<typeof setTimeout> | undefined;
  private lastClientWidth = 0;
  private lastClientHeight = 0;

  constructor(private readonly options: PdfViewerOptions) {
    this.doc = options.container.ownerDocument;
    this.win = this.doc.defaultView as Window & typeof globalThis;
    adoptViewerStyles(this.doc);
    this.root = this.doc.createElement('div');
    this.root.className = 'pdfv';
    this.scroller = this.doc.createElement('div');
    this.scroller.className = 'pdfv-scroller';
    this.scroller.tabIndex = 0;
    this.scroller.setAttribute('role', 'document');
    this.scroller.setAttribute('aria-label', options.label ?? 'PDF document');
    this.pagesEl = this.doc.createElement('div');
    this.pagesEl.className = 'pdfv-pages';
    this.scroller.appendChild(this.pagesEl);
    this.root.appendChild(this.scroller);
    options.container.appendChild(this.root);
    this.thumbnails = new ThumbnailQueue(() => [...this.views.values()].every((v) => v.pending === null));
    this.scroller.addEventListener('scroll', this.onScroll, { passive: true });
    this.scroller.addEventListener('keydown', this.onKeydown);
    if (typeof this.win.ResizeObserver === 'function') {
      this.resizeObserver = new this.win.ResizeObserver(() => this.onResize());
      this.resizeObserver.observe(this.scroller);
    }
  }

  // ---- State ---------------------------------------------------------------------------------------------------------------------------------------

  get phase(): ViewerPhase { return this.phaseValue; }
  get error(): PdfViewerError | null { return this.errorValue; }
  get numPages(): number { return this.session?.numPages ?? 0; }
  /** 0-based. */
  get currentPage(): number { return this.currentPageValue; }
  get zoom(): ZoomState { return this.zoomState; }
  get rotation(): number { return this.rotationValue; }
  get findState(): FindState { return this.findStateValue; }
  /** The scrolling element (for the host to focus). */
  get scrollElement(): HTMLElement { return this.scroller; }
  /** The loaded pdf.js document, for a host that needs more of it; null before `load`. */
  get pdfDocument(): PdfDocumentProxy | null { return this.session?.doc ?? null; }

  on<E extends PdfViewerEventName>(event: E, listener: (payload: PdfViewerEvents[E]) => void): () => void {
    let set = this.listeners.get(event);
    if (set === undefined) this.listeners.set(event, (set = new Set()));
    const registered = set;
    registered.add(listener as Listener);
    return () => registered.delete(listener as Listener);
  }

  private emit<E extends PdfViewerEventName>(event: E, payload: PdfViewerEvents[E]): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) {
      try {
        (listener as (p: PdfViewerEvents[E]) => void)(payload);
      } catch {
        // a host handler's failure never breaks the viewer
      }
    }
  }

  // ---- Loading -------------------------------------------------------------------------------------------------------------------------------------

  /** Opens a document, replacing any open one. Never rejects: a failure becomes `phase === 'error'`, the `error` and an `error` event. */
  async load(source: PdfSource, progress?: (loaded: number, total: number | undefined) => void): Promise<void> {
    if (this.destroyed) return;
    const run = ++this.loadRun;
    await this.closeDocument();
    if (this.destroyed || run !== this.loadRun) return;
    this.phaseValue = 'loading';
    this.errorValue = null;
    let session: PdfDocumentSession;
    try {
      session = await PdfDocumentSession.open(this.options.pdfjs, source, {
        maxImageSize: this.options.maxImageSize,
        onProgress: progress,
        onTransferError: (error) => this.fail(mapPdfError(error), run),
      });
    } catch (error) {
      this.fail(error instanceof PdfOpenError ? error.detail : mapPdfError(error), run);
      return;
    }
    if (this.destroyed || run !== this.loadRun) {
      await session.destroy();
      return;
    }
    this.session = session;
    try {
      const first = await session.getPage(0);
      this.defaultGeometry = session.geometryOf(first);
      this.geometries = new Array<PageGeometry | undefined>(session.numPages);
      this.geometries[0] = this.defaultGeometry;
    } catch (error) {
      this.fail(mapPdfError(error), run);
      return;
    }
    if (this.destroyed || run !== this.loadRun) return;
    this.layout = new PageLayoutIndex(session.numPages, 1, GAP_PX, PADDING_PX);
    this.finder = new FindController(session.numPages, (i) => session.getPageText(i), (state, matches) => this.onFindChange(state, matches));
    this.phaseValue = 'ready';
    this.currentPageValue = 0;
    this.lastClientWidth = this.scroller.clientWidth;
    this.lastClientHeight = this.scroller.clientHeight;
    this.applyFit();
    this.relayout(false);
    this.scroller.scrollTop = 0;
    this.update();
    this.emit('documentloaded', { numPages: session.numPages });
    this.emit('zoomchange', { ...this.zoomState, scale: this.pixelScale() });
    this.emit('pagechange', { pageIndex: 0, numPages: session.numPages });
    void session.outline().then((nodes) => {
      if (run === this.loadRun) this.emit('outlineloaded', { hasOutline: nodes.length > 0 });
    });
    this.scheduleSizePrefetch(run);
  }

  private fail(error: PdfViewerError, run: number): void {
    if (this.destroyed || run !== this.loadRun || error.kind === 'cancelled') return;
    void this.closeDocument().then(() => {
      if (this.destroyed || run !== this.loadRun) return;
      this.phaseValue = 'error';
      this.errorValue = error;
      this.emit('error', error);
    });
  }

  private async closeDocument(): Promise<void> {
    clearTimeout(this.renderTimer);
    this.renderTimer = undefined;
    clearTimeout(this.sizePrefetchTimer);
    this.finder?.cancel();
    this.thumbnails.cancelAll();
    for (const index of [...this.views.keys()]) this.unmountPage(index);
    this.pagesEl.replaceChildren();
    const session = this.session;
    this.session = null;
    this.layout = null;
    this.finder = null;
    this.geometries = [];
    this.maxPageWidth = 0;
    this.findByPage.clear();
    this.findStateValue = EMPTY_FIND_STATE;
    this.pendingReveal = null;
    this.revealedOrdinal = -2;
    this.phaseValue = 'idle';
    this.markers = [];
    if (session !== null) await session.destroy();
  }

  /** Cancels every render, search and transfer, frees the document and removes the viewer's DOM. Safe to call twice. */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.loadRun++;
    this.win.cancelAnimationFrame(this.rafScroll);
    this.resizeObserver?.disconnect();
    this.scroller.removeEventListener('scroll', this.onScroll);
    this.scroller.removeEventListener('keydown', this.onKeydown);
    void this.closeDocument();
    this.thumbnails.dispose();
    this.listeners.clear();
    this.root.remove();
  }

  // ---- Geometry ------------------------------------------------------------------------------------------------------------------------------------

  private pixelScale(): number {
    return this.zoomState.factor * CSS_UNITS;
  }

  private geometryOf(index: number): PageGeometry {
    return this.geometries[index] ?? this.defaultGeometry;
  }

  /** The page's geometry once it has been read, else the first page's; null when there is no such page. */
  getPageGeometry(pageIndex: number): PageGeometry | null {
    return this.session === null || pageIndex < 0 || pageIndex >= this.numPages ? null : this.geometryOf(pageIndex);
  }

  /** The rendered size of a page (CSS pixels) at the current zoom and rotation. */
  getPageSize(pageIndex: number): { width: number; height: number } | null {
    const geometry = this.getPageGeometry(pageIndex);
    return geometry === null ? null : viewportSize(geometry, this.pixelScale(), this.rotationValue);
  }

  /** The current transform of a page (user space to viewport pixels from the page element's top-left corner). */
  getPageTransform(pageIndex: number): PageTransform | null {
    const geometry = this.getPageGeometry(pageIndex);
    return geometry === null ? null : pageTransform(geometry, this.pixelScale(), this.rotationValue);
  }

  /** A PDF user-space point of a page to viewport pixels (CSS pixels from the page element's top-left corner). */
  pageToViewport(pageIndex: number, point: Point): [number, number] | null {
    const transform = this.getPageTransform(pageIndex);
    return transform === null ? null : pageToViewport(transform, point);
  }

  /** Viewport pixels (from the page element's top-left corner) to a PDF user-space point. */
  viewportToPage(pageIndex: number, point: Point): [number, number] | null {
    const transform = this.getPageTransform(pageIndex);
    return transform === null ? null : viewportToPage(transform, point);
  }

  /** A point in client coordinates (a pointer event) to the page it is over and its PDF user-space point; null when it is over no mounted page. */
  clientToPage(clientX: number, clientY: number): { pageIndex: number; point: [number, number] } | null {
    for (const view of this.views.values()) {
      const rect = view.el.getBoundingClientRect();
      if (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) continue;
      const point = this.viewportToPage(view.index, [clientX - rect.left, clientY - rect.top]);
      if (point !== null) return { pageIndex: view.index, point };
    }
    return null;
  }

  private recomputeWidths(): void {
    let widest = 0;
    const scale = this.pixelScale();
    const known = this.geometries.length > 0 ? this.geometries : [this.defaultGeometry];
    for (const geometry of known) if (geometry !== undefined) widest = Math.max(widest, viewportSize(geometry, scale, this.rotationValue).width);
    this.maxPageWidth = widest;
  }

  /** Reads every height again (a zoom or rotation change, or the first layout). With `keepPosition` the page at the top of the viewport stays there. */
  private relayout(keepPosition: boolean): void {
    const layout = this.layout;
    if (layout === null) return;
    const anchorPage = keepPosition ? layout.pageAt(this.scroller.scrollTop) : 0;
    const fraction = keepPosition ? (this.scroller.scrollTop - layout.offsetOf(anchorPage)) / Math.max(1, layout.heightOf(anchorPage)) : 0;
    const scale = this.pixelScale();
    layout.setAll((i) => viewportSize(this.geometryOf(i), scale, this.rotationValue).height);
    this.recomputeWidths();
    this.sizeContent();
    if (keepPosition) this.scroller.scrollTop = layout.offsetOf(anchorPage) + fraction * layout.heightOf(anchorPage);
    for (const view of this.views.values()) this.positionPage(view);
  }

  private sizeContent(): void {
    const layout = this.layout;
    if (layout === null) return;
    this.pagesEl.style.height = `${layout.totalHeight}px`;
    this.pagesEl.style.width = `${Math.max(this.scroller.clientWidth, this.maxPageWidth + PADDING_PX * 2)}px`;
  }

  private positionPage(view: PageView): void {
    const layout = this.layout;
    if (layout === null) return;
    const { width, height } = viewportSize(this.geometryOf(view.index), this.pixelScale(), this.rotationValue);
    const contentWidth = Math.max(this.scroller.clientWidth, this.maxPageWidth + PADDING_PX * 2);
    view.el.style.top = `${layout.offsetOf(view.index)}px`;
    view.el.style.left = `${Math.max(PADDING_PX, (contentWidth - width) / 2)}px`;
    view.el.style.width = `${width}px`;
    view.el.style.height = `${height}px`;
  }

  /** A page's real geometry became known: its height is corrected, and the position of what the reader is looking at is kept. */
  private setGeometry(index: number, geometry: PageGeometry): void {
    const layout = this.layout;
    const had = this.geometries[index];
    this.geometries[index] = geometry;
    if (layout === null) return;
    const changed = had === undefined || had.view.some((v, i) => v !== geometry.view[i]) || had.rotate !== geometry.rotate;
    if (!changed) return;
    const { width, height } = viewportSize(geometry, this.pixelScale(), this.rotationValue);
    const anchorPage = layout.pageAt(this.scroller.scrollTop);
    const before = layout.offsetOf(anchorPage);
    const heightChanged = layout.setHeight(index, height);
    if (!heightChanged && width <= this.maxPageWidth) return;
    if (heightChanged && index < anchorPage) this.scroller.scrollTop += layout.offsetOf(anchorPage) - before;
    if (width > this.maxPageWidth) this.maxPageWidth = width;
    this.sizeContent();
    for (const view of this.views.values()) this.positionPage(view);
    this.emit('layoutchange', {});
  }

  // ---- Zoom and rotation ---------------------------------------------------------------------------------------------------------------------------

  setZoom(factor: number): void {
    this.applyZoom({ mode: 'custom', factor: clampZoom(factor) });
  }

  zoomIn(): void {
    this.setZoom(stepZoom(this.zoomState.factor, 1));
  }

  zoomOut(): void {
    this.setZoom(stepZoom(this.zoomState.factor, -1));
  }

  fitWidth(): void {
    this.applyZoom({ mode: 'fit-width', factor: this.zoomState.factor });
  }

  fitPage(): void {
    this.applyZoom({ mode: 'fit-page', factor: this.zoomState.factor });
  }

  /** Rotates the view by a multiple of 90 degrees (the PDF is not changed). */
  rotateBy(degrees: number): void {
    this.setRotation(this.rotationValue + degrees);
  }

  setRotation(degrees: number): void {
    const next = normalizeRotation(degrees);
    if (next === this.rotationValue) return;
    this.rotationValue = next;
    this.applyFit();
    // The old canvas is the wrong shape: drop every rendering, then draw again.
    for (const view of this.views.values()) this.resetView(view, true);
    this.relayout(true);
    this.emit('rotationchange', { rotation: next });
    this.emit('zoomchange', { ...this.zoomState, scale: this.pixelScale() });
    this.update();
  }

  private applyZoom(next: ZoomState): void {
    if (this.layout === null) {
      this.zoomState = next;
      return;
    }
    const previous = this.zoomState;
    this.zoomState = next;
    this.applyFit();
    if (previous.mode === this.zoomState.mode && previous.factor === this.zoomState.factor) return;
    const ratio = this.zoomState.factor / (previous.factor || 1);
    const centre = this.scroller.scrollLeft + this.scroller.clientWidth / 2;
    this.relayout(true);
    this.scroller.scrollLeft = Math.max(0, centre * ratio - this.scroller.clientWidth / 2);
    // Keep the old pixels on screen (stretched) until the new rendering is ready.
    for (const view of this.views.values()) this.resetView(view, false);
    this.emit('zoomchange', { ...this.zoomState, scale: this.pixelScale() });
    this.scheduleRender();
    this.update(false);
  }

  /** Recomputes the factor of a fit mode from the frame and the current page. */
  private applyFit(): void {
    if (this.zoomState.mode === 'custom') return;
    const size = viewportSize(this.geometryOf(this.currentPageValue), CSS_UNITS, this.rotationValue);
    const factor = fitZoom(this.zoomState.mode, size.width, size.height, this.scroller.clientWidth, this.scroller.clientHeight, PADDING_PX);
    this.zoomState = { mode: this.zoomState.mode, factor };
  }

  private onResize(): void {
    if (this.destroyed || this.layout === null) return;
    const width = this.scroller.clientWidth;
    const height = this.scroller.clientHeight;
    if (width === this.lastClientWidth && height === this.lastClientHeight) return;
    this.lastClientWidth = width;
    this.lastClientHeight = height;
    if (this.zoomState.mode !== 'custom') {
      const previous = this.zoomState.factor;
      this.applyFit();
      if (Math.abs(previous - this.zoomState.factor) > 1e-4) {
        this.relayout(true);
        for (const view of this.views.values()) this.resetView(view, false);
        this.emit('zoomchange', { ...this.zoomState, scale: this.pixelScale() });
        this.scheduleRender();
      }
    } else {
      this.sizeContent();
      for (const view of this.views.values()) this.positionPage(view);
    }
    this.update(false);
  }

  // ---- Scrolling and page mounting -----------------------------------------------------------------------------------------------------------------

  private readonly onScroll = (): void => {
    if (this.rafScroll !== 0) return;
    this.rafScroll = this.win.requestAnimationFrame(() => {
      this.rafScroll = 0;
      this.update();
    });
  };

  /** Mounts what is visible (and the overscan), unmounts the rest, reports the current page. Synchronous, so a programmatic scroll is reflected at once. */
  private update(render = true): void {
    const layout = this.layout;
    const session = this.session;
    if (layout === null || session === null || this.destroyed) return;
    const top = this.scroller.scrollTop;
    const height = this.scroller.clientHeight;
    const overscan = (this.options.overscanPages ?? 1) * layout.heightOf(this.currentPageValue);
    const range = layout.visibleRange(top, height, overscan);
    if (range === null) return;
    for (const index of [...this.views.keys()]) if (index < range.first || index > range.last) this.unmountPage(index);
    for (let i = range.first; i <= range.last; i++) {
      const view = this.mountPage(i);
      if (render && this.renderTimer === undefined) this.ensureRendered(view);
    }
    const current = layout.currentPage(top, height);
    if (current >= 0 && current !== this.currentPageValue) {
      this.currentPageValue = current;
      if (this.zoomState.mode === 'fit-page') {
        // A page of another shape under fit-page needs another factor.
        const before = this.zoomState.factor;
        this.applyFit();
        if (Math.abs(before - this.zoomState.factor) > 1e-4) {
          this.relayout(true);
          for (const view of this.views.values()) this.resetView(view, false);
          this.emit('zoomchange', { ...this.zoomState, scale: this.pixelScale() });
          this.scheduleRender();
        }
      }
      this.emit('pagechange', { pageIndex: current, numPages: session.numPages });
    }
  }

  private scheduleRender(): void {
    clearTimeout(this.renderTimer);
    this.renderTimer = setTimeout(() => {
      this.renderTimer = undefined;
      this.update();
    }, RENDER_DEBOUNCE_MS);
  }

  private mountPage(index: number): PageView {
    let view = this.views.get(index);
    if (view === undefined) {
      const el = this.doc.createElement('div');
      el.className = 'pdfv-page';
      el.dataset['pageIndex'] = String(index);
      el.setAttribute('role', 'group');
      el.setAttribute('aria-label', `Page ${index + 1}`);
      view = { index, el, content: null, pending: null };
      this.views.set(index, view);
      this.pagesEl.appendChild(el);
      this.positionPage(view);
    }
    return view;
  }

  private unmountPage(index: number): void {
    const view = this.views.get(index);
    if (view === undefined) return;
    this.resetView(view, true);
    view.el.remove();
    this.views.delete(index);
  }

  /** Throws away a page's renderings. With `clear` the page goes blank; without, a finished canvas stays visible (stretched) until the next rendering replaces it. */
  private resetView(view: PageView, clear: boolean): void {
    if (view.pending !== null) {
      this.disposeContent(view.pending);
      view.pending = null;
    }
    const content = view.content;
    if (content === null) return;
    if (!clear && content.done) {
      // Everything on top of the canvas belongs to the old scale: the text layer, links and overlay go, the canvas is kept.
      this.emit('pageunrender', { pageIndex: view.index });
      try { content.textLayer?.cancel(); } catch { /* finished */ }
      content.textEl.replaceChildren();
      content.linksEl.replaceChildren();
      content.overlay.replaceChildren();
      content.highlighted.clear();
      content.done = false;
      content.releaseSelecting();
      content.key = '';
      return;
    }
    if (content.done) this.emit('pageunrender', { pageIndex: view.index });
    this.disposeContent(content);
    view.content = null;
  }

  private disposeContent(content: Content): void {
    content.cancelled = true;
    try { content.renderTask?.cancel(); } catch { /* finished */ }
    try { content.textLayer?.cancel(); } catch { /* finished */ }
    content.releaseSelecting();
    content.canvas.width = 0;
    content.canvas.height = 0;
    content.wrapper.remove();
  }

  private renderKey(): string {
    return `${this.pixelScale()}|${this.rotationValue}`;
  }

  // ---- Rendering -----------------------------------------------------------------------------------------------------------------------------------

  private ensureRendered(view: PageView): void {
    const key = this.renderKey();
    if (view.pending !== null && view.pending.key === key) return;
    if (view.content !== null && view.content.key === key && view.content.done) return;
    if (view.pending !== null) {
      this.disposeContent(view.pending);
      view.pending = null;
    }
    void this.renderPage(view, key);
  }

  private async renderPage(view: PageView, key: string): Promise<void> {
    const session = this.session;
    if (session === null) return;
    const wrapper = this.doc.createElement('div');
    wrapper.className = 'pdfv-content';
    const canvas = this.doc.createElement('canvas');
    canvas.className = 'pdfv-canvas';
    canvas.setAttribute('aria-hidden', 'true');
    const textEl = this.doc.createElement('div');
    textEl.className = 'textLayer';
    const linksEl = this.doc.createElement('div');
    linksEl.className = 'pdfv-links';
    const overlay = this.doc.createElement('div');
    overlay.className = 'pdfv-overlay';
    overlay.dataset['pageOverlay'] = String(view.index);
    wrapper.append(canvas, textEl, linksEl, overlay);
    const content: Content = {
      key,
      wrapper,
      canvas,
      textEl,
      linksEl,
      overlay,
      transform: pageTransform(this.geometryOf(view.index), this.pixelScale(), this.rotationValue),
      renderTask: null,
      textLayer: null,
      textIndex: null,
      done: false,
      cancelled: false,
      highlighted: new Set(),
      releaseSelecting: () => undefined,
    };
    if (view.content !== null) wrapper.dataset['pending'] = '';
    view.pending = content;
    try {
      const page = await session.getPage(view.index);
      if (content.cancelled) return;
      this.setGeometry(view.index, session.geometryOf(page));
      const scale = this.pixelScale();
      const total = normalizeRotation(page.rotate + this.rotationValue);
      const viewport = page.getViewport({ scale, rotation: total });
      content.transform = pageTransform(session.geometryOf(page), scale, this.rotationValue);
      this.positionPage(view);
      view.el.appendChild(wrapper);
      // The page element defines the variables the text layer's CSS reads (Milestone 965).
      wrapper.style.setProperty('--total-scale-factor', String(viewport.scale));
      wrapper.style.setProperty('--scale-factor', String(viewport.scale));
      const dpr = this.win.devicePixelRatio || 1;
      const maxPixels = this.options.maxCanvasPixels ?? DEFAULT_MAX_CANVAS_PIXELS;
      const area = Math.max(1, viewport.width * viewport.height);
      const output = Math.min(dpr, Math.sqrt(maxPixels / area));
      canvas.width = Math.max(1, Math.floor(viewport.width * output));
      canvas.height = Math.max(1, Math.floor(viewport.height * output));
      this.options.pdfjs.setLayerDimensions(textEl, viewport);
      textEl.style.transform = textLayerTransform(viewport, total);
      const task = page.render({ canvas, viewport, transform: output === 1 ? undefined : [output, 0, 0, output, 0, 0] });
      content.renderTask = task;
      const textLayer = new this.options.pdfjs.TextLayer({ textContentSource: page.streamTextContent(), container: textEl, viewport });
      content.textLayer = textLayer;
      const [index] = await Promise.all([session.getPageTextIndex(view.index).catch(() => null), task.promise, textLayer.render()]);
      if (content.cancelled) return;
      content.textIndex = index;
      const end = this.doc.createElement('div');
      end.className = 'endOfContent';
      textEl.appendChild(end);
      content.releaseSelecting = this.trackSelecting(textEl);
      await this.buildLinks(page, viewport, content);
      if (content.cancelled) return;
      content.done = true;
      const old = view.content;
      if (old !== null) {
        if (old.done) this.emit('pageunrender', { pageIndex: view.index });
        this.disposeContent(old);
      }
      delete wrapper.dataset['pending'];
      view.content = content;
      view.pending = null;
      this.emit('pagerender', { pageIndex: view.index, element: view.el, overlay, transform: content.transform } satisfies PageRenderEvent);
      this.applyHighlights(view);
      this.maybeReveal(view);
    } catch (error) {
      if (content.cancelled) return;
      // One page that will not draw must not take the document down: it stays blank.
      void mapPdfError(error);
      this.disposeContent(content);
      if (view.pending === content) view.pending = null;
    }
  }

  /** pdf.js's trick for a text selection that runs off the end of a span: while the pointer is down the `endOfContent` element covers the whole layer. */
  private trackSelecting(textEl: HTMLElement): () => void {
    const down = (): void => { textEl.classList.add('selecting'); };
    const up = (): void => { textEl.classList.remove('selecting'); };
    textEl.addEventListener('pointerdown', down);
    this.doc.addEventListener('pointerup', up);
    this.doc.addEventListener('pointercancel', up);
    return () => {
      textEl.removeEventListener('pointerdown', down);
      this.doc.removeEventListener('pointerup', up);
      this.doc.removeEventListener('pointercancel', up);
    };
  }

  /** Link annotations as focusable boxes. A web link goes to `onLinkClick` (http and https only; this never opens it); a destination scrolls this viewer. */
  private async buildLinks(page: PdfPageProxy, viewport: { convertToViewportPoint(x: number, y: number): number[] }, content: Content): Promise<void> {
    let annotations: unknown[];
    try {
      annotations = (await page.getAnnotations({ intent: 'display' })) as unknown[];
    } catch {
      return;
    }
    let count = 0;
    for (const raw of annotations) {
      if (count >= MAX_LINKS_PER_PAGE) break;
      const ann = raw as { subtype?: unknown; rect?: unknown; url?: unknown; unsafeUrl?: unknown; dest?: unknown };
      if (ann.subtype !== 'Link' || !Array.isArray(ann.rect) || ann.rect.length < 4) continue;
      const url = safeHttpUrl(ann.url ?? ann.unsafeUrl);
      const dest = url === null && ann.dest !== undefined && ann.dest !== null ? ann.dest : null;
      if (url === null && dest === null) continue;
      const [x0, y0, x1, y1] = ann.rect as number[];
      const a = viewport.convertToViewportPoint(x0, y0);
      const b = viewport.convertToViewportPoint(x1, y1);
      if (![...a, ...b].every(Number.isFinite)) continue;
      const link = this.doc.createElement('a');
      link.className = 'pdfv-link';
      link.setAttribute('role', 'link');
      link.tabIndex = 0;
      link.style.left = `${Math.min(a[0], b[0])}px`;
      link.style.top = `${Math.min(a[1], b[1])}px`;
      link.style.width = `${Math.abs(a[0] - b[0])}px`;
      link.style.height = `${Math.abs(a[1] - b[1])}px`;
      link.setAttribute('aria-label', url !== null ? `Link to ${url}` : 'Link to another place in this document');
      const activate = (event: Event): void => {
        event.preventDefault();
        if (url !== null) this.options.onLinkClick?.(url);
        else if (dest !== null) void this.goToDestination(dest);
      };
      link.addEventListener('click', activate);
      link.addEventListener('keydown', (event) => { if (event.key === 'Enter') activate(event); });
      content.linksEl.appendChild(link);
      count++;
    }
  }

  private scheduleSizePrefetch(run: number): void {
    const session = this.session;
    if (session === null || session.numPages > (this.options.sizePrefetchMaxPages ?? 400)) return;
    let next = 1;
    const step = (): void => {
      if (this.destroyed || run !== this.loadRun || this.session !== session) return;
      const stop = Math.min(session.numPages, next + 8);
      const batch: Promise<void>[] = [];
      for (; next < stop; next++) {
        const index = next;
        if (this.geometries[index] !== undefined) continue;
        batch.push(session.getPage(index).then((page) => { if (run === this.loadRun) this.setGeometry(index, session.geometryOf(page)); }, () => undefined));
      }
      void Promise.all(batch).then(() => {
        if (next < session.numPages) this.sizePrefetchTimer = setTimeout(step, 30);
      });
    };
    this.sizePrefetchTimer = setTimeout(step, 250);
  }

  // ---- Navigation ----------------------------------------------------------------------------------------------------------------------------------

  /** Scrolls so page `pageIndex` (0-based) is at the top. */
  scrollToPage(pageIndex: number): void {
    const layout = this.layout;
    if (layout === null) return;
    const index = Math.min(Math.max(0, Math.trunc(pageIndex)), layout.count - 1);
    this.scroller.scrollTop = Math.max(0, layout.offsetOf(index) - PADDING_PX);
    this.update();
  }

  /** Scrolls to a resolved destination: the page, and the point the PDF names when it names one. */
  scrollToDestination(target: Pick<DestinationTarget, 'pageIndex' | 'x' | 'y'>): void {
    const layout = this.layout;
    if (layout === null) return;
    const index = Math.min(Math.max(0, target.pageIndex), layout.count - 1);
    const geometry = this.geometryOf(index);
    let top = layout.offsetOf(index) - PADDING_PX;
    if (target.y !== null) {
      const point = pageToViewport(pageTransform(geometry, this.pixelScale(), this.rotationValue), [target.x ?? geometry.view[0], target.y]);
      top = layout.offsetOf(index) + point[1] - PADDING_PX;
    }
    this.scroller.scrollTop = Math.max(0, top);
    this.update();
  }

  /** A named or explicit PDF destination (an outline entry's `dest`, a link's): resolved, then scrolled to. False when it points nowhere. */
  async goToDestination(dest: unknown): Promise<boolean> {
    const session = this.session;
    if (session === null) return false;
    const target = await session.resolveDestination(dest).catch(() => null);
    if (target === null || session !== this.session) return false;
    this.scrollToDestination(target);
    return true;
  }

  /** The PDF's own outline as a tree whose entries know their page (empty when there is none). */
  async getOutline(): Promise<OutlineNode[]> {
    return this.session === null ? [] : this.session.outline();
  }

  // ---- Text, find and selection --------------------------------------------------------------------------------------------------------------------

  /** The text of a page as the viewer searches and anchors it (what `resolveAnchor` is given). */
  async getPageText(pageIndex: number): Promise<string> {
    const session = this.session;
    if (session === null || pageIndex < 0 || pageIndex >= session.numPages) return '';
    return session.getPageText(pageIndex).catch(() => '');
  }

  /** Searches the whole document (case-insensitive unless asked; bounded). Updates arrive as `find` events; the first match at or after the current page is shown. */
  find(query: string, options: { caseSensitive?: boolean } = {}): void {
    if (this.finder === null) return;
    this.revealedOrdinal = -2;
    void this.finder.search(query, { caseSensitive: options.caseSensitive === true, startPage: this.currentPageValue });
  }

  findNext(): void {
    if (this.finder?.next()) this.reveal(this.finder.state.current);
  }

  findPrevious(): void {
    if (this.finder?.previous()) this.reveal(this.finder.state.current);
  }

  findClear(): void {
    this.finder?.clear();
  }

  private onFindChange(state: FindState, matches: readonly FindMatch[]): void {
    const previous = this.findByPage;
    this.findStateValue = state;
    const byPage = new Map<number, { match: FindMatch; ordinal: number }[]>();
    matches.forEach((match, ordinal) => {
      const list = byPage.get(match.pageIndex);
      if (list === undefined) byPage.set(match.pageIndex, [{ match, ordinal }]);
      else list.push({ match, ordinal });
    });
    this.findByPage = byPage;
    for (const index of new Set([...previous.keys(), ...byPage.keys()])) {
      const view = this.views.get(index);
      if (view !== undefined) this.applyHighlights(view);
    }
    this.emit('find', state);
    if (state.current >= 0 && state.current !== this.revealedOrdinal && state.query !== '') {
      this.revealedOrdinal = state.current;
      this.reveal(state.current);
    }
  }

  /** Shows match `ordinal`: its page is scrolled to if it is not drawn yet, then the match is centred. */
  private reveal(ordinal: number): void {
    const match = this.finder?.matches[ordinal];
    if (match === undefined) return;
    this.revealedOrdinal = ordinal;
    const view = this.views.get(match.pageIndex);
    if (view?.content?.done === true) {
      this.applyHighlights(view);
      this.centreMatch(view);
      return;
    }
    this.pendingReveal = ordinal;
    this.scrollToPage(match.pageIndex);
  }

  private maybeReveal(view: PageView): void {
    const ordinal = this.pendingReveal;
    if (ordinal === null) return;
    const match = this.finder?.matches[ordinal];
    if (match === undefined || match.pageIndex !== view.index) return;
    this.pendingReveal = null;
    this.centreMatch(view);
  }

  private centreMatch(view: PageView): void {
    const span = view.content?.textEl.querySelector('.pdfv-match-current');
    if (span === null || span === undefined) return;
    const a = span.getBoundingClientRect();
    const b = this.scroller.getBoundingClientRect();
    if (a.top < b.top + 24 || a.bottom > b.bottom - 24) this.scroller.scrollTop += a.top - b.top - this.scroller.clientHeight / 2 + a.height / 2;
    if (a.left < b.left || a.right > b.right) this.scroller.scrollLeft += a.left - b.left - this.scroller.clientWidth / 2 + a.width / 2;
    this.update();
  }

  /** Puts the match highlights of one page into its text layer (and takes the old ones out). The item text is restored from the page text index, so nothing else of the layer changes. */
  private applyHighlights(view: PageView): void {
    const content = view.content;
    if (content === null || !content.done || content.textLayer === null) return;
    const divs = content.textLayer.textDivs;
    const index = content.textIndex;
    if (index === null) return;
    for (const i of content.highlighted) {
      const div = divs[i];
      const text = itemText(index, i);
      if (div !== undefined && text !== null) div.textContent = text;
    }
    content.highlighted.clear();
    const entries = this.findByPage.get(view.index);
    if (entries === undefined) return;
    const perItem = new Map<number, { start: number; end: number; current: boolean }[]>();
    for (const { match, ordinal } of entries) {
      for (const range of spanToItemRanges(index, match)) {
        const list = perItem.get(range.item) ?? [];
        list.push({ start: range.start, end: range.end, current: ordinal === this.findStateValue.current });
        perItem.set(range.item, list);
      }
    }
    for (const [item, ranges] of perItem) {
      const div = divs[item];
      const text = itemText(index, item);
      if (div === undefined || text === null) continue;
      const fragment = this.doc.createDocumentFragment();
      let at = 0;
      for (const r of ranges.sort((x, y) => x.start - y.start)) {
        if (r.start < at) continue;
        if (r.start > at) fragment.appendChild(this.doc.createTextNode(text.slice(at, r.start)));
        const mark = this.doc.createElement('span');
        mark.className = r.current ? 'pdfv-match pdfv-match-current' : 'pdfv-match';
        mark.style.position = 'static';
        mark.textContent = text.slice(r.start, r.end);
        fragment.appendChild(mark);
        at = r.end;
      }
      if (at < text.length) fragment.appendChild(this.doc.createTextNode(text.slice(at)));
      div.replaceChildren(fragment);
      content.highlighted.add(item);
    }
  }

  /** One anchor per page the current text selection touches (page index, quads in PDF user space, quote with context); empty when nothing is selected. */
  selectionToAnchors(): Anchor[] {
    const pages: SelectionPage[] = [];
    for (const view of this.views.values()) {
      const content = view.content;
      if (content === null || !content.done || content.textLayer === null || content.textIndex === null) continue;
      pages.push({ pageIndex: view.index, element: view.el, textLayer: content.textEl, textDivs: content.textLayer.textDivs, index: content.textIndex, transform: content.transform });
    }
    return anchorsFromSelection(this.doc.getSelection(), pages);
  }

  /** The anchor of the selection on its first page, or null. */
  selectionToAnchor(): Anchor | null {
    return this.selectionToAnchors()[0] ?? null;
  }

  /** The empty layer above a rendered page (null when the page is not drawn). The host owns what it draws there; it is created again, empty, with each rendering (`pagerender`). */
  getPageOverlay(pageIndex: number): HTMLElement | null {
    const content = this.views.get(pageIndex)?.content;
    return content?.done === true ? content.overlay : null;
  }

  /** The page element of a mounted page. */
  getPageElement(pageIndex: number): HTMLElement | null {
    return this.views.get(pageIndex)?.el ?? null;
  }

  /** The pages that are drawn right now, as `pagerender` reported them: for a host that attaches its layer after the first pages were drawn. */
  getRenderedPages(): PageRenderEvent[] {
    const pages: PageRenderEvent[] = [];
    for (const view of this.views.values()) {
      const content = view.content;
      if (content?.done === true) pages.push({ pageIndex: view.index, element: view.el, overlay: content.overlay, transform: content.transform });
    }
    return pages.sort((a, b) => a.pageIndex - b.pageIndex);
  }

  // ---- The outline panel's annotation list ---------------------------------------------------------------------------------------------------------

  /** Replaces the list of the owner's annotations shown in the outline panel (bounded and sorted by page); the panel jumps to `pageIndex` with `scrollToPage`. */
  setAnnotationMarkers(markers: readonly AnnotationMarker[]): void {
    this.markers = normalizeMarkers(markers, this.numPages);
    this.emit('markerschange', { markers: this.markers });
  }

  getAnnotationMarkers(): readonly AnnotationMarker[] {
    return this.markers;
  }

  // ---- Thumbnails ----------------------------------------------------------------------------------------------------------------------------------

  /** Draws a thumbnail of a page into `canvas` at low priority (one at a time, only while no page is being drawn). Returns a function that cancels it. The thumbnail follows the viewer's rotation. */
  renderThumbnail(pageIndex: number, canvas: HTMLCanvasElement, cssWidth: number): () => void {
    const session = this.session;
    if (session === null) return () => undefined;
    return this.thumbnails.enqueue(async (signal) => {
      const page = await session.getPage(pageIndex);
      if (signal.cancelled) return;
      const rotation = normalizeRotation(page.rotate + this.rotationValue);
      const base = page.getViewport({ scale: 1, rotation });
      const dpr = Math.min(2, this.win.devicePixelRatio || 1);
      const viewport = page.getViewport({ scale: (cssWidth * dpr) / Math.max(1, base.width), rotation });
      canvas.width = Math.max(1, Math.floor(viewport.width));
      canvas.height = Math.max(1, Math.floor(viewport.height));
      const task = page.render({ canvas, viewport });
      signal.onCancel(() => { try { task.cancel(); } catch { /* finished */ } });
      await task.promise;
    });
  }

  // ---- Keyboard ------------------------------------------------------------------------------------------------------------------------------------

  private readonly onKeydown = (event: KeyboardEvent): void => {
    if (this.layout === null) return;
    const target = event.target as HTMLElement | null;
    if (target !== null && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
    const mod = event.ctrlKey || event.metaKey;
    if (mod && (event.key === 'f' || event.key === 'F')) {
      event.preventDefault();
      this.emit('findrequest', {});
      return;
    }
    if (event.altKey) return;
    switch (event.key) {
      case '+':
      case '=':
        event.preventDefault();
        this.zoomIn();
        return;
      case '-':
      case '_':
        event.preventDefault();
        this.zoomOut();
        return;
      case '0':
        event.preventDefault();
        this.setZoom(1);
        return;
    }
    if (mod || event.shiftKey) return;
    switch (event.key) {
      case 'PageDown':
        event.preventDefault();
        this.scroller.scrollTop += this.scroller.clientHeight * 0.9;
        this.update();
        return;
      case 'PageUp':
        event.preventDefault();
        this.scroller.scrollTop -= this.scroller.clientHeight * 0.9;
        this.update();
        return;
      case 'Home':
        event.preventDefault();
        this.scrollToPage(0);
        return;
      case 'End':
        event.preventDefault();
        this.scroller.scrollTop = this.layout.totalHeight;
        this.update();
        return;
    }
  };

  /** Runs the viewer's key handling for a key the host received (a host that binds keys on its own element). */
  handleKeydown(event: KeyboardEvent): void {
    this.onKeydown(event);
  }
}

/** The text of text-layer item `i`, sliced from the page text (which holds the items back to back; a newline may follow one). */
function itemText(index: PageTextIndex, i: number): string | null {
  const start = index.itemStarts[i];
  const length = index.itemLengths[i];
  return start === undefined ? null : index.text.slice(start, start + length);
}

/** pdf.js lays the text layer out unrotated, so the viewer rotates it (the Android spike's finding: without it every selection is misplaced on a rotated page). */
function textLayerTransform(viewport: { rawDims: object; scale: number }, rotation: number): string {
  const dims = viewport.rawDims as { pageWidth: number; pageHeight: number };
  const w = dims.pageWidth * viewport.scale;
  const h = dims.pageHeight * viewport.scale;
  switch (rotation) {
    case 90: return `matrix(0,1,-1,0,${h},0)`;
    case 180: return `matrix(-1,0,0,-1,${w},${h})`;
    case 270: return `matrix(0,-1,1,0,0,${w})`;
    default: return '';
  }
}
