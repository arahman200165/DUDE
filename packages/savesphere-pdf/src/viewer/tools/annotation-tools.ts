/**
 * The annotation tools on the viewer's page overlays (32-SS4, Milestone 978, PD-226): text markup, comments, text boxes, ink, the eraser and the lasso, over one `AnnotationLayer`.
 * Framework-free: a host (the Angular reader on the web, a WebView bundle on Android later) builds one `AnnotationTools` for a viewer and a layer, drives it through `chooseTool` and the
 * action methods, and renders its own toolbar from `state` and `onChange`. Nothing here touches the PDF bytes or the network: every write goes to the layer's `Y.Doc`, which the host syncs.
 *
 * Per rendered page (`pagerender`) it adds one `.pdfa` root to the viewer's overlay with, in order: an SVG of the markup, the ink container (ink space, a CSS matrix to the viewport), the text
 * boxes, the comment icons and a creation surface that only takes pointers while the Note or Text box tool is chosen. Pointer events are off on everything the current tool does not need, so
 * the page keeps its text selection, links and scrolling. Zoom and rotation re-render a page, which rebuilds its root from the model: nothing here keeps page geometry.
 */
import type * as Y from 'yjs';
import { AnnotationInvalidError, AnnotationLimitError } from '../../limits.js';
import type { AnnotationLayer } from '../../layer.js';
import { DEFAULT_ANNOTATION_COLORS, type CommentAnnotation, type LayerAnnotation, type MarkupKind, type TextBoxAnnotation } from '../../types.js';
import type { PdfViewer } from '../pdf-viewer.js';
import type { PageRenderEvent } from '../types.js';
import { CSS_UNITS, viewportToPage, type PageGeometry, type PageTransform, type Point } from '../coordinates.js';
import { annotationsHitByEraser, annotationsInLasso, commentIconBox, hitTestAnnotation, markupById, markupShapes, COMMENT_ICON_PX } from './hit-test.js';
import type { InkSurfaceFactory, PageInkSurface } from './ink-surface.js';
import { wetPixelRatio } from './ink-surface.js';
import { annotationMarkers, markupFromSelection, snippet } from './markup.js';
import { clientToInk, cssMatrix, inkPageSize, inkToViewportMatrix, viewportDeltaToUser } from './page-space.js';
import { TextBinding, adjustCaret } from './text-binding.js';
import {
  boxViewport, fontPixels, keepOnPage, moveRect, rectFromDrag, resizeRect, type BoxHandle,
} from './text-box-geometry.js';
import {
  AnnotationToolState, colorGroupOf, inkPointerAllowed, isInkTool, isMarkupTool, toolForKey, type AnnotationToolName, type ToolsState,
} from './tool-state.js';
import { ANNOTATION_LOCAL_ORIGIN, createAnnotationUndo } from './undo.js';

/** The part of `PdfViewer` the tools use (a spec passes a fake). */
export type AnnotationViewerHost = Pick<
  PdfViewer,
  'on' | 'getPageTransform' | 'getPageGeometry' | 'getPageElement' | 'getRenderedPages' | 'selectionToAnchors' | 'setAnnotationMarkers' | 'scrollToPage' | 'scrollElement'
>;

export interface AnnotationToolsOptions {
  viewer: AnnotationViewerHost;
  /** The layer the annotation writes go through. Build it with `origin: ANNOTATION_LOCAL_ORIGIN` and a `newId`. */
  layer: AnnotationLayer;
  /** The same document with the ink controller's origin and ID source, for `pageInk` stores. Required for ink. */
  inkLayer?: AnnotationLayer;
  inkFactory?: InkSurfaceFactory;
  /** The origins the undo manager tracks besides the annotation origin (the ink controller's). */
  inkOrigins?: readonly unknown[];
  state?: AnnotationToolState;
  now?: () => number;
  /** A sentence for the host's polite status line: a refusal, a limit. */
  onNotice?: (message: string) => void;
}

type Listener = () => void;

interface BoxView {
  el: HTMLElement;
  text: HTMLTextAreaElement;
  binding: TextBinding;
}

interface PageView {
  pageIndex: number;
  event: PageRenderEvent;
  geometry: PageGeometry;
  root: HTMLElement;
  svg: SVGSVGElement;
  inkEl: HTMLElement;
  boxesEl: HTMLElement;
  notesEl: HTMLElement;
  surface: HTMLElement;
  boxes: Map<string, BoxView>;
  notes: Map<string, HTMLElement>;
  ink: PageInkSurface | null;
  inkUnsubscribe: (() => void) | null;
  cleanups: Array<() => void>;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const NUDGE_PX = 4;
const NUDGE_BIG_PX = 24;

function make<K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K, className: string): HTMLElementTagNameMap[K] {
  const el = doc.createElement(tag);
  el.className = className;
  return el;
}

export class AnnotationTools {
  readonly state: AnnotationToolState;
  readonly undoManager: Y.UndoManager;

  private readonly viewer: AnnotationViewerHost;
  private readonly layer: AnnotationLayer;
  private readonly inkLayer: AnnotationLayer | undefined;
  private readonly inkFactory: InkSurfaceFactory | undefined;
  private readonly now: () => number;
  private readonly onNotice: ((message: string) => void) | undefined;
  private readonly doc: Document;
  private readonly win: Window & typeof globalThis;
  private readonly views = new Map<number, PageView>();
  private readonly listeners = new Set<Listener>();
  private readonly cleanups: Array<() => void> = [];
  private renderQueued = false;
  private destroyed = false;
  private popover: { pageIndex: number; id: string; el: HTMLElement; text: HTMLTextAreaElement; binding: TextBinding; fresh: boolean } | null = null;
  private freshBox: string | null = null;
  private pendingFocus: string | null = null;
  private lastPointerType = 'mouse';

  constructor(options: AnnotationToolsOptions) {
    this.viewer = options.viewer;
    this.layer = options.layer;
    this.inkLayer = options.inkLayer;
    this.inkFactory = options.inkFactory;
    this.now = options.now ?? (() => Date.now());
    this.onNotice = options.onNotice;
    this.state = options.state ?? new AnnotationToolState();
    const scroller = this.viewer.scrollElement;
    this.doc = scroller.ownerDocument;
    this.win = this.doc.defaultView as Window & typeof globalThis;
    this.undoManager = createAnnotationUndo(this.layer.doc, [ANNOTATION_LOCAL_ORIGIN, ...(options.inkOrigins ?? [])]);
    const changed = (): void => this.emit();
    this.undoManager.on('stack-item-added', changed);
    this.undoManager.on('stack-item-popped', changed);
    this.undoManager.on('stack-cleared', changed);

    this.cleanups.push(this.viewer.on('pagerender', (event) => this.mountPage(event)));
    this.cleanups.push(this.viewer.on('pageunrender', ({ pageIndex }) => this.unmountPage(pageIndex)));
    this.cleanups.push(this.state.subscribe((next, previous) => this.onStateChange(next, previous)));
    const schedule = (): void => this.scheduleRender();
    this.layer.doc.on('update', schedule);
    this.cleanups.push(() => this.layer.doc.off('update', schedule));

    const on = <E extends keyof HTMLElementEventMap>(type: E, handler: (event: HTMLElementEventMap[E]) => void, capture = false): void => {
      scroller.addEventListener(type, handler as EventListener, capture);
      this.cleanups.push(() => scroller.removeEventListener(type, handler as EventListener, capture));
    };
    on('keydown', (event) => this.onKeydown(event));
    on('click', (event) => this.onClick(event));
    on('pointerdown', (event) => { this.lastPointerType = event.pointerType; }, true);
    on('pointerup', () => this.win.setTimeout(() => this.onSelectionPossiblyDone(), 0));
    on('keyup', (event) => { if (event.key.startsWith('Arrow') && event.shiftKey) this.win.setTimeout(() => this.onSelectionPossiblyDone(), 0); });

    for (const event of this.viewer.getRenderedPages()) this.mountPage(event);
    this.refreshMarkers();
  }

  // ---- Host API --------------------------------------------------------------------------------------------------------------------------------------

  onChange(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    for (const l of [...this.listeners]) l();
  }

  get canUndo(): boolean {
    return this.undoManager.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.undoManager.redoStack.length > 0;
  }

  /** The tool bar's choice. A refused tool leaves the state's `notice` (view-only, read-only). Choosing a markup tool with text already selected marks it up at once. */
  chooseTool(tool: AnnotationToolName): void {
    this.state.dispatch({ type: 'tool', tool });
    if (this.state.get().tool === tool && isMarkupTool(tool)) this.applyMarkup();
  }

  /** Marks up the current text selection with the chosen markup tool's kind and colour. Returns how many annotations were created. */
  applyMarkup(kind?: MarkupKind): number {
    const state = this.state.get();
    const wanted = kind ?? (isMarkupTool(state.tool) ? state.tool : null);
    if (wanted === null || !state.writable) return 0;
    this.undoManager.stopCapturing();
    const result = markupFromSelection(this.layer, this.viewer, wanted, state.colors[wanted], this.now());
    this.undoManager.stopCapturing();
    if (result.error !== undefined) this.notice(result.error);
    if (result.ids.length > 0) {
      this.doc.getSelection()?.removeAllRanges();
      this.state.dispatch({ type: 'select', pageIndex: result.pageIndexes[0]!, ids: result.ids.filter((_, i) => result.pageIndexes[i] === result.pageIndexes[0]) });
    }
    return result.ids.length;
  }

  undo(): boolean {
    this.closePopover(true);
    const done = this.undoManager.undo() !== null;
    this.afterHistory();
    return done;
  }

  redo(): boolean {
    this.closePopover(true);
    const done = this.undoManager.redo() !== null;
    this.afterHistory();
    return done;
  }

  private afterHistory(): void {
    this.pruneSelection();
    this.scheduleRender();
    this.emit();
  }

  /** The selected annotations (the model's view of them), in selection order. */
  selectedAnnotations(): LayerAnnotation[] {
    const selection = this.state.get().selection;
    if (selection === null) return [];
    return selection.ids.map((id) => this.layer.get(selection.pageIndex, id)).filter((a): a is LayerAnnotation => a !== undefined);
  }

  /** Strokes the lasso selected, summed over the mounted pages. */
  inkSelectionCount(): number {
    let n = 0;
    for (const view of this.views.values()) n += view.ink?.selection().length ?? 0;
    return n;
  }

  get hasSelection(): boolean {
    return this.state.get().selection !== null || this.inkSelectionCount() > 0;
  }

  /** Recolours the selected annotations (and sets the tool's colour). */
  setSelectedColor(color: string): void {
    const selection = this.state.get().selection;
    const group = colorGroupOf(this.state.get().tool);
    if (group !== null) this.state.dispatch({ type: 'color', group, color });
    if (selection === null || !this.state.get().writable) return;
    this.write(() => {
      for (const id of selection.ids) this.layer.setColor(selection.pageIndex, id, color);
    });
  }

  /** Sets the font size for the next text boxes and for the selected one. */
  setFontSize(size: number): void {
    this.state.dispatch({ type: 'font-size', size });
    const selection = this.state.get().selection;
    if (selection === null || !this.state.get().writable) return;
    const fontSize = this.state.get().fontSize;
    this.write(() => {
      for (const a of this.selectedAnnotations()) if (a.kind === 'textbox') this.layer.setFontSize(selection.pageIndex, a.id, fontSize);
    });
  }

  /** Deletes the selected annotations and the lasso-selected strokes, as one undo step. */
  deleteSelection(): boolean {
    if (!this.state.get().writable) return false;
    const selection = this.state.get().selection;
    let any = false;
    this.undoManager.stopCapturing();
    this.write(() => {
      if (selection !== null) for (const id of selection.ids) any = this.layer.delete(selection.pageIndex, id) || any;
    });
    for (const view of this.views.values()) if (view.ink !== null && view.ink.selection().length > 0) any = view.ink.deleteSelection() || any;
    this.undoManager.stopCapturing();
    this.state.dispatch({ type: 'clear-selection' });
    return any;
  }

  /** Moves everything the lasso selected by a screen-space vector (CSS pixels): text boxes and comments by their corner or point, ink by its transform. Markup cannot move. */
  nudgeSelection(dx: number, dy: number): boolean {
    if (!this.state.get().writable) return false;
    const selection = this.state.get().selection;
    let moved = false;
    this.undoManager.stopCapturing();
    if (selection !== null) {
      const transform = this.viewer.getPageTransform(selection.pageIndex);
      if (transform !== null) {
        const [du, dv] = viewportDeltaToUser(transform, [dx, dy]);
        this.write(() => {
          for (const a of this.selectedAnnotations()) {
            if (a.kind === 'textbox') moved = this.layer.move(a.pageIndex, a.id, [a.rect.x + du, a.rect.y + dv]) || moved;
            else if (a.kind === 'comment' && 'point' in a.target) moved = this.layer.move(a.pageIndex, a.id, [a.target.point[0] + du, a.target.point[1] + dv]) || moved;
          }
        });
      }
    }
    for (const view of this.views.values()) {
      if (view.ink === null || view.ink.selection().length === 0) continue;
      const matrix = inkToViewportMatrix(view.geometry, this.currentTransform(view));
      const inverse = clientToInk(matrix, { left: 0, top: 0 }, dx, dy);
      const origin = clientToInk(matrix, { left: 0, top: 0 }, 0, 0);
      if (inverse !== null && origin !== null) moved = view.ink.moveSelection(inverse[0] - origin[0], inverse[1] - origin[1]) || moved;
    }
    this.undoManager.stopCapturing();
    return moved;
  }

  /** Adds a comment to the one markup annotation that is selected and opens its editor. */
  addCommentToSelection(): string | null {
    const selection = this.state.get().selection;
    if (selection === null || selection.ids.length !== 1 || !this.state.get().writable) return null;
    const target = this.layer.get(selection.pageIndex, selection.ids[0]!);
    if (target === undefined || target.kind === 'comment' || target.kind === 'textbox') return null;
    let id: string | null = null;
    this.undoManager.stopCapturing();
    this.write(() => {
      id = this.layer.addComment({ pageIndex: selection.pageIndex, target: { annotationId: target.id }, text: '', color: this.state.get().colors.note, createdAt: this.now() });
    });
    if (id !== null) this.openComment(selection.pageIndex, id, true);
    return id;
  }

  /** Scrolls to an annotation's page and selects it (the outline panel's jump). */
  reveal(pageIndex: number, id: string): void {
    this.viewer.scrollToPage(pageIndex);
    const annotation = this.layer.get(pageIndex, id);
    if (annotation !== undefined) this.state.dispatch({ type: 'select', pageIndex, ids: [id] });
  }

  /** Tells the tools the ink tool state changed (the pen was seen, the finger toggle moved, a tool was chosen). */
  refreshInk(): void {
    for (const view of this.views.values()) view.ink?.refresh();
    this.applyToolAttributes();
    this.emit();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.closePopover(true);
    for (const index of [...this.views.keys()]) this.unmountPage(index);
    for (const c of this.cleanups.splice(0)) c();
    this.undoManager.destroy();
    this.listeners.clear();
  }

  // ---- Internals -------------------------------------------------------------------------------------------------------------------------------------

  private notice(message: string): void {
    this.onNotice?.(message);
  }

  /** Runs a write, turning a model refusal into a notice. */
  private write(fn: () => void): boolean {
    try {
      fn();
      return true;
    } catch (error) {
      if (error instanceof AnnotationLimitError || error instanceof AnnotationInvalidError) {
        this.notice(error.message);
        return false;
      }
      throw error;
    }
  }

  private currentTransform(view: PageView): PageTransform {
    return this.viewer.getPageTransform(view.pageIndex) ?? view.event.transform;
  }

  private onStateChange(next: ToolsState, previous: ToolsState): void {
    if (next.tool !== previous.tool) {
      if (next.tool !== 'select' && next.tool !== 'lasso') for (const view of this.views.values()) view.ink?.clearSelection();
      if (next.tool !== 'note') this.closePopover(true);
    }
    this.applyToolAttributes();
    if (next.selection !== previous.selection || next.writable !== previous.writable) this.scheduleRender();
    for (const view of this.views.values()) view.ink?.refresh();
    this.emit();
  }

  private pruneSelection(): void {
    const selection = this.state.get().selection;
    if (selection === null) return;
    const kept = selection.ids.filter((id) => this.layer.get(selection.pageIndex, id) !== undefined);
    if (kept.length !== selection.ids.length) this.state.dispatch({ type: 'select', pageIndex: selection.pageIndex, ids: kept });
  }

  private applyToolAttributes(): void {
    const state = this.state.get();
    for (const view of this.views.values()) {
      view.root.dataset['tool'] = state.tool;
      view.root.dataset['ink'] = isInkTool(state.tool) ? 'on' : 'off';
      view.root.dataset['writable'] = state.writable ? 'true' : 'false';
    }
  }

  private scheduleRender(): void {
    if (this.renderQueued || this.destroyed) return;
    this.renderQueued = true;
    queueMicrotask(() => {
      this.renderQueued = false;
      if (this.destroyed) return;
      this.pruneSelection();
      for (const view of this.views.values()) this.renderPage(view);
      this.refreshMarkers();
      this.emit();
    });
  }

  private refreshMarkers(): void {
    this.viewer.setAnnotationMarkers(annotationMarkers(this.layer));
  }

  // ---- Pages -----------------------------------------------------------------------------------------------------------------------------------------

  private mountPage(event: PageRenderEvent): void {
    if (this.destroyed) return;
    this.unmountPage(event.pageIndex);
    const geometry = this.viewer.getPageGeometry(event.pageIndex);
    if (geometry === null) return;
    const doc = this.doc;
    const root = make(doc, 'div', 'pdfa');
    root.dataset['page'] = String(event.pageIndex);
    const svg = doc.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'pdfa-markup');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('width', String(event.transform.width));
    svg.setAttribute('height', String(event.transform.height));
    const inkEl = make(doc, 'div', 'pdfa-ink');
    const boxesEl = make(doc, 'div', 'pdfa-boxes');
    const notesEl = make(doc, 'div', 'pdfa-notes');
    const surface = make(doc, 'div', 'pdfa-surface');
    root.append(svg, inkEl, boxesEl, notesEl, surface);
    event.overlay.appendChild(root);
    const view: PageView = { pageIndex: event.pageIndex, event, geometry, root, svg, inkEl, boxesEl, notesEl, surface, boxes: new Map(), notes: new Map(), ink: null, inkUnsubscribe: null, cleanups: [] };
    this.views.set(event.pageIndex, view);
    this.layoutInk(view);
    this.attachSurface(view);
    this.attachInkExtras(view);
    this.applyToolAttributes();
    this.renderPage(view);
  }

  private unmountPage(pageIndex: number): void {
    const view = this.views.get(pageIndex);
    if (view === undefined) return;
    if (this.popover?.pageIndex === pageIndex) this.closePopover(true);
    view.inkUnsubscribe?.();
    view.ink?.destroy();
    for (const c of view.cleanups.splice(0)) c();
    view.root.remove();
    this.views.delete(pageIndex);
  }

  /** Lays the page's ink container out at the page's ink-space size and matrix, and builds its ink surface. */
  private layoutInk(view: PageView): void {
    const size = inkPageSize(view.geometry);
    const matrix = inkToViewportMatrix(view.geometry, view.event.transform);
    const style = view.inkEl.style;
    style.width = `${size.width}px`;
    style.height = `${size.height}px`;
    style.transform = cssMatrix(matrix);
    const factory = this.inkFactory;
    const source = this.inkLayer ?? this.layer;
    if (factory === undefined) return;
    const store = source.pageInk(view.pageIndex);
    view.ink = factory({
      container: view.inkEl,
      pageIndex: view.pageIndex,
      store,
      mapClientPoint: (clientX, clientY) => {
        const rect = view.event.element.getBoundingClientRect();
        return clientToInk(inkToViewportMatrix(view.geometry, this.currentTransform(view)), rect, clientX, clientY);
      },
      pixelRatio: () => wetPixelRatio(this.win.devicePixelRatio || 1, view.event.transform.scale / (CSS_UNITS * (view.geometry.userUnit ?? 1)), size.width, size.height),
      isActive: () => isInkTool(this.state.get().tool),
      isEnabled: () => this.state.get().writable,
    });
    view.inkUnsubscribe = view.ink.subscribe(() => this.emit());
  }

  // ---- Rendering -------------------------------------------------------------------------------------------------------------------------------------

  private renderPage(view: PageView): void {
    const transform = this.currentTransform(view);
    const annotations = this.layer.list(view.pageIndex);
    const markups = markupById(annotations);
    const state = this.state.get();
    const selected = new Set(state.selection?.pageIndex === view.pageIndex ? state.selection.ids : []);

    // Markup: one SVG, rebuilt each time (a few shapes).
    const frag = this.doc.createDocumentFragment();
    for (const a of annotations) {
      if (a.kind !== 'highlight' && a.kind !== 'underline' && a.kind !== 'strikeout') continue;
      const color = a.color ?? DEFAULT_ANNOTATION_COLORS[a.kind];
      for (const shape of markupShapes(transform, a.anchor, a.kind)) {
        if (shape.type === 'polygon') {
          const poly = this.doc.createElementNS(SVG_NS, 'polygon');
          poly.setAttribute('points', shape.points.map((p) => `${p[0]},${p[1]}`).join(' '));
          poly.setAttribute('fill', color);
          poly.setAttribute('class', 'pdfa-highlight');
          if (selected.has(a.id)) poly.setAttribute('data-selected', '');
          frag.appendChild(poly);
        } else {
          const line = this.doc.createElementNS(SVG_NS, 'line');
          line.setAttribute('x1', String(shape.from[0]));
          line.setAttribute('y1', String(shape.from[1]));
          line.setAttribute('x2', String(shape.to[0]));
          line.setAttribute('y2', String(shape.to[1]));
          line.setAttribute('stroke', color);
          line.setAttribute('stroke-width', String(Math.max(1.25, transform.scale * 0.9)));
          line.setAttribute('class', 'pdfa-line');
          if (selected.has(a.id)) line.setAttribute('data-selected', '');
          frag.appendChild(line);
        }
      }
    }
    view.svg.replaceChildren(frag);
    view.svg.dataset['count'] = String(annotations.length);

    // Comment icons.
    const liveNotes = new Set<string>();
    for (const a of annotations) {
      if (a.kind !== 'comment') continue;
      const box = commentIconBox(transform, a, markups);
      if (box === null) continue;
      liveNotes.add(a.id);
      let el = view.notes.get(a.id);
      if (el === undefined) {
        el = this.makeNote(view, a);
        view.notes.set(a.id, el);
        view.notesEl.appendChild(el);
      }
      el.style.left = `${box.left}px`;
      el.style.top = `${box.top}px`;
      el.style.setProperty('--pdfa-color', a.color ?? DEFAULT_ANNOTATION_COLORS.comment);
      el.setAttribute('aria-label', a.text.trim() === '' ? 'Empty comment' : `Comment: ${snippet(a.text, 80)}`);
      el.title = a.text.trim() === '' ? 'Comment' : snippet(a.text, 120);
      if (selected.has(a.id)) el.setAttribute('data-selected', '');
      else el.removeAttribute('data-selected');
    }
    for (const [id, el] of [...view.notes]) {
      if (!liveNotes.has(id)) {
        el.remove();
        view.notes.delete(id);
      }
    }

    // Text boxes.
    const liveBoxes = new Set<string>();
    for (const a of annotations) {
      if (a.kind !== 'textbox') continue;
      liveBoxes.add(a.id);
      let box = view.boxes.get(a.id);
      if (box === undefined) {
        box = this.makeBox(view, a);
        view.boxes.set(a.id, box);
        view.boxesEl.appendChild(box.el);
      }
      this.placeBox(box, a, transform);
      if (selected.has(a.id)) box.el.setAttribute('data-selected', '');
      else box.el.removeAttribute('data-selected');
      box.text.readOnly = !state.writable;
      const next = box.binding.remote(box.text.value);
      if (next !== null) this.setTextareaValue(box.text, next);
      if (this.pendingFocus === a.id) {
        this.pendingFocus = null;
        const text = box.text;
        queueMicrotask(() => text.focus());
      }
    }
    for (const [id, box] of [...view.boxes]) {
      if (!liveBoxes.has(id)) {
        box.el.remove();
        view.boxes.delete(id);
      }
    }
    if (this.popover?.pageIndex === view.pageIndex) this.refreshPopover();
  }

  private setTextareaValue(textarea: HTMLTextAreaElement, value: string): void {
    const caret = textarea.selectionStart ?? value.length;
    const before = textarea.value;
    textarea.value = value;
    if (this.doc.activeElement === textarea) {
      const at = adjustCaret(before, value, caret);
      textarea.setSelectionRange(at, at);
    }
  }

  private placeBox(box: BoxView, a: TextBoxAnnotation, transform: PageTransform): void {
    const view = boxViewport(transform, a.rect);
    const style = box.el.style;
    style.left = `${view.centre[0] - view.width / 2}px`;
    style.top = `${view.centre[1] - view.height / 2}px`;
    style.width = `${view.width}px`;
    style.height = `${view.height}px`;
    style.transform = view.rotation === 0 ? '' : `rotate(${view.rotation}deg)`;
    box.text.style.fontSize = `${fontPixels(a.fontSize, transform)}px`;
    box.text.style.color = a.color ?? DEFAULT_ANNOTATION_COLORS.textbox;
  }

  private makeNote(view: PageView, a: CommentAnnotation): HTMLElement {
    const el = make(this.doc, 'button', 'pdfa-note');
    el.type = 'button';
    el.dataset['id'] = a.id;
    el.addEventListener('click', (event) => {
      event.stopPropagation();
      this.state.dispatch({ type: 'select', pageIndex: view.pageIndex, ids: [a.id] });
      this.openComment(view.pageIndex, a.id, false);
    });
    return el;
  }

  // ---- Text boxes ------------------------------------------------------------------------------------------------------------------------------------

  private makeBox(view: PageView, a: TextBoxAnnotation): BoxView {
    const doc = this.doc;
    const el = make(doc, 'div', 'pdfa-box');
    el.dataset['id'] = a.id;
    const text = make(doc, 'textarea', 'pdfa-box-text');
    text.setAttribute('aria-label', 'Text box text');
    text.spellcheck = true;
    text.value = this.layer.text(view.pageIndex, a.id)?.toString() ?? a.text;
    const grip = make(doc, 'div', 'pdfa-grip');
    grip.dataset['part'] = 'move';
    grip.title = 'Drag to move the text box';
    grip.setAttribute('role', 'button');
    grip.setAttribute('aria-label', 'Move text box');
    el.append(text, grip);
    const binding = new TextBinding({
      read: () => this.layer.text(view.pageIndex, a.id)?.toString() ?? '',
      write: (value) => { this.write(() => this.layer.setText(view.pageIndex, a.id, value)); },
    });
    text.addEventListener('compositionstart', () => binding.compositionStart());
    text.addEventListener('compositionend', () => {
      const next = binding.compositionEnd(text.value);
      if (next !== null) this.setTextareaValue(text, next);
    });
    text.addEventListener('input', (event) => binding.input(text.value, (event as InputEvent).isComposing === true));
    text.addEventListener('focus', () => this.state.dispatch({ type: 'select', pageIndex: view.pageIndex, ids: [a.id] }));
    text.addEventListener('blur', () => {
      if (this.freshBox === a.id) {
        this.freshBox = null;
        if ((this.layer.text(view.pageIndex, a.id)?.toString() ?? '') === '' && this.state.get().writable) this.write(() => void this.layer.delete(view.pageIndex, a.id));
      }
    });
    text.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        text.blur();
        this.viewer.scrollElement.focus();
      }
    });
    for (const handle of ['nw', 'ne', 'se', 'sw'] as const) {
      const h = make(doc, 'div', 'pdfa-handle');
      h.dataset['part'] = handle;
      h.setAttribute('aria-hidden', 'true');
      el.appendChild(h);
    }
    el.addEventListener('pointerdown', (event) => this.onBoxPointerDown(event, view, a.id));
    return { el, text, binding };
  }

  /** Move (the grip) and resize (a corner handle) of a text box: a live preview from the geometry functions, one write on release. */
  private onBoxPointerDown(event: PointerEvent, view: PageView, id: string): void {
    const part = (event.target as HTMLElement | null)?.dataset?.['part'];
    if (part === undefined || event.button !== 0 || !this.state.get().writable) return;
    const annotation = this.layer.get(view.pageIndex, id);
    const boxView = view.boxes.get(id);
    if (annotation === undefined || annotation.kind !== 'textbox' || boxView === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    const target = event.target as HTMLElement;
    target.setPointerCapture?.(event.pointerId);
    this.state.dispatch({ type: 'select', pageIndex: view.pageIndex, ids: [id] });
    const start = annotation.rect;
    const x0 = event.clientX;
    const y0 = event.clientY;
    let rect = start;
    const compute = (clientX: number, clientY: number): void => {
      const transform = this.currentTransform(view);
      const delta: Point = [clientX - x0, clientY - y0];
      const next = part === 'move' ? moveRect(start, delta, transform) : resizeRect(start, part as BoxHandle, delta, transform);
      rect = keepOnPage(next, view.geometry.view);
      this.placeBox(boxView, { ...annotation, rect }, transform);
    };
    const move = (e: PointerEvent): void => compute(e.clientX, e.clientY);
    const finish = (commit: boolean): void => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', up);
      target.removeEventListener('pointercancel', cancel);
      if (!commit || (rect.x === start.x && rect.y === start.y && rect.width === start.width && rect.height === start.height)) {
        this.scheduleRender();
        this.placeBox(boxView, annotation, this.currentTransform(view));
        return;
      }
      this.undoManager.stopCapturing();
      this.write(() => {
        this.layer.doc.transact(() => {
          this.layer.move(view.pageIndex, id, [rect.x, rect.y]);
          this.layer.resizeTextBox(view.pageIndex, id, [rect.width, rect.height]);
        }, ANNOTATION_LOCAL_ORIGIN);
      });
      this.undoManager.stopCapturing();
    };
    const up = (): void => finish(true);
    const cancel = (): void => finish(false);
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', up);
    target.addEventListener('pointercancel', cancel);
  }

  // ---- Creation surface (note and text box) -------------------------------------------------------------------------------------------------------------

  private attachSurface(view: PageView): void {
    const surface = view.surface;
    let preview: HTMLElement | null = null;
    let start: Point | null = null;
    const local = (event: PointerEvent): Point => {
      const rect = view.event.element.getBoundingClientRect();
      return [event.clientX - rect.left, event.clientY - rect.top];
    };
    const onDown = (event: PointerEvent): void => {
      const state = this.state.get();
      if (event.button !== 0 || !state.writable || (state.tool !== 'textbox' && state.tool !== 'note')) return;
      event.preventDefault();
      surface.setPointerCapture?.(event.pointerId);
      start = local(event);
      if (state.tool === 'textbox') {
        preview = make(this.doc, 'div', 'pdfa-preview');
        surface.appendChild(preview);
      }
    };
    const onMove = (event: PointerEvent): void => {
      if (start === null || preview === null) return;
      const now = local(event);
      preview.style.left = `${Math.min(start[0], now[0])}px`;
      preview.style.top = `${Math.min(start[1], now[1])}px`;
      preview.style.width = `${Math.abs(start[0] - now[0])}px`;
      preview.style.height = `${Math.abs(start[1] - now[1])}px`;
    };
    const onUp = (event: PointerEvent): void => {
      const from = start;
      start = null;
      preview?.remove();
      preview = null;
      if (from === null) return;
      const state = this.state.get();
      const transform = this.currentTransform(view);
      const to = local(event);
      this.undoManager.stopCapturing();
      if (state.tool === 'note') {
        const point = this.viewportToUser(view, to);
        let id: string | null = null;
        this.write(() => {
          id = this.layer.addComment({ pageIndex: view.pageIndex, target: { point }, text: '', color: state.colors.note, createdAt: this.now() });
        });
        this.state.dispatch({ type: 'tool', tool: 'select' });
        if (id !== null) {
          this.state.dispatch({ type: 'select', pageIndex: view.pageIndex, ids: [id] });
          this.renderPage(view);
          this.openComment(view.pageIndex, id, true);
        }
      } else if (state.tool === 'textbox') {
        const rect = keepOnPage(rectFromDrag(from, to, transform), view.geometry.view);
        let id: string | null = null;
        this.write(() => {
          id = this.layer.addTextBox({ pageIndex: view.pageIndex, rect, fontSize: state.fontSize, text: '', color: state.colors.textbox, createdAt: this.now() });
        });
        this.state.dispatch({ type: 'tool', tool: 'select' });
        if (id !== null) {
          this.freshBox = id;
          this.pendingFocus = id;
          this.state.dispatch({ type: 'select', pageIndex: view.pageIndex, ids: [id] });
          this.renderPage(view);
        }
      }
      this.undoManager.stopCapturing();
    };
    const onCancel = (): void => {
      start = null;
      preview?.remove();
      preview = null;
    };
    surface.addEventListener('pointerdown', onDown);
    surface.addEventListener('pointermove', onMove);
    surface.addEventListener('pointerup', onUp);
    surface.addEventListener('pointercancel', onCancel);
  }

  private viewportToUser(view: PageView, point: Point): [number, number] {
    return viewportToPage(this.currentTransform(view), point);
  }

  // ---- Comments --------------------------------------------------------------------------------------------------------------------------------------

  private openComment(pageIndex: number, id: string, fresh: boolean): void {
    this.closePopover(true);
    const view = this.views.get(pageIndex);
    const body = this.layer.text(pageIndex, id);
    if (view === undefined || body === undefined) return;
    const doc = this.doc;
    const el = make(doc, 'div', 'pdfa-pop');
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', 'Comment');
    const text = make(doc, 'textarea', 'pdfa-pop-text');
    text.setAttribute('aria-label', 'Comment text');
    text.placeholder = 'Write a comment';
    text.value = body.toString();
    text.readOnly = !this.state.get().writable;
    el.appendChild(text);
    const binding = new TextBinding({
      read: () => this.layer.text(pageIndex, id)?.toString() ?? '',
      write: (value) => { this.write(() => this.layer.setText(pageIndex, id, value)); },
    });
    text.addEventListener('compositionstart', () => binding.compositionStart());
    text.addEventListener('compositionend', () => {
      const next = binding.compositionEnd(text.value);
      if (next !== null) this.setTextareaValue(text, next);
    });
    text.addEventListener('input', (event) => binding.input(text.value, (event as InputEvent).isComposing === true));
    text.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        this.closePopover(true);
        this.viewer.scrollElement.focus();
      }
    });
    text.addEventListener('blur', () => this.win.setTimeout(() => { if (this.popover?.el === el && !el.contains(this.doc.activeElement)) this.closePopover(true); }, 0));
    view.root.appendChild(el);
    this.popover = { pageIndex, id, el, text, binding, fresh };
    this.positionPopover();
    queueMicrotask(() => text.focus());
  }

  private positionPopover(): void {
    const popover = this.popover;
    if (popover === null) return;
    const view = this.views.get(popover.pageIndex);
    if (view === undefined) return;
    const transform = this.currentTransform(view);
    const annotations = this.layer.list(view.pageIndex);
    const comment = annotations.find((a) => a.id === popover.id);
    if (comment === undefined || comment.kind !== 'comment') return;
    const box = commentIconBox(transform, comment, markupById(annotations));
    if (box === null) return;
    const width = 240;
    const left = box.right + 4 + width > transform.width ? Math.max(0, box.left - width - 4) : box.right + 4;
    popover.el.style.left = `${left}px`;
    popover.el.style.top = `${Math.max(0, Math.min(box.top, transform.height - 120))}px`;
  }

  private refreshPopover(): void {
    const popover = this.popover;
    if (popover === null) return;
    if (this.layer.get(popover.pageIndex, popover.id) === undefined) {
      this.closePopover(false);
      return;
    }
    const next = popover.binding.remote(popover.text.value);
    if (next !== null) this.setTextareaValue(popover.text, next);
    this.positionPopover();
  }

  /** Commits and closes the comment editor. An empty comment is not kept (a note on a point with nothing in it is removed). */
  private closePopover(commit: boolean): void {
    const popover = this.popover;
    if (popover === null) return;
    this.popover = null;
    popover.el.remove();
    if (!commit || !this.state.get().writable) return;
    const body = this.layer.text(popover.pageIndex, popover.id)?.toString();
    if (body !== undefined && body.trim() === '') this.write(() => void this.layer.delete(popover.pageIndex, popover.id));
  }

  // ---- Click, keys, selection ------------------------------------------------------------------------------------------------------------------------

  private pageViewFor(target: EventTarget | null): PageView | null {
    const pageEl = (target as HTMLElement | null)?.closest?.('.pdfv-page') as HTMLElement | null | undefined;
    const index = pageEl?.dataset['pageIndex'];
    return index === undefined ? null : (this.views.get(Number(index)) ?? null);
  }

  private onClick(event: MouseEvent): void {
    const state = this.state.get();
    if (state.tool !== 'select' && state.tool !== 'lasso') return;
    if ((event.target as HTMLElement | null)?.closest?.('.pdfa-box, .pdfa-note, .pdfa-pop') !== null) return;
    const selection = this.doc.getSelection();
    if (selection !== null && !selection.isCollapsed) return;
    const view = this.pageViewFor(event.target);
    if (view === null) {
      if (state.selection !== null && state.tool === 'select') this.state.dispatch({ type: 'clear-selection' });
      return;
    }
    const rect = view.event.element.getBoundingClientRect();
    const hit = hitTestAnnotation(this.layer.list(view.pageIndex), this.currentTransform(view), [event.clientX - rect.left, event.clientY - rect.top], this.lastPointerType === 'touch' ? 8 : 2);
    if (hit === undefined) this.state.dispatch({ type: 'clear-selection' });
    else this.state.dispatch({ type: 'select', pageIndex: view.pageIndex, ids: [hit.id] });
  }

  /** After a pointer or key release: with a markup tool chosen, a finished text selection is marked up. */
  private onSelectionPossiblyDone(): void {
    if (this.destroyed || !isMarkupTool(this.state.get().tool)) return;
    this.applyMarkup();
  }

  private onKeydown(event: KeyboardEvent): void {
    const target = event.target as HTMLElement | null;
    const editing = target?.tagName === 'TEXTAREA' || target?.tagName === 'INPUT' || target?.isContentEditable === true;
    const mod = event.ctrlKey || event.metaKey;
    if (!editing && mod && !event.altKey && (event.key === 'z' || event.key === 'Z' || event.key === 'y' || event.key === 'Y')) {
      event.preventDefault();
      if (event.key.toLowerCase() === 'y' || event.shiftKey) this.redo();
      else this.undo();
      return;
    }
    if (editing) return;
    const tool = toolForKey(event);
    if (tool !== null) {
      event.preventDefault();
      this.chooseTool(tool);
      return;
    }
    if (mod || event.altKey) return;
    if ((event.key === 'Delete' || event.key === 'Backspace') && this.hasSelection) {
      event.preventDefault();
      this.deleteSelection();
      return;
    }
    if (event.key.startsWith('Arrow') && this.hasSelection && this.state.get().tool === 'lasso') {
      const step = event.shiftKey ? NUDGE_BIG_PX : NUDGE_PX;
      const delta: Point = event.key === 'ArrowLeft' ? [-step, 0] : event.key === 'ArrowRight' ? [step, 0] : event.key === 'ArrowUp' ? [0, -step] : [0, step];
      event.preventDefault();
      this.nudgeSelection(delta[0], delta[1]);
    }
  }

  // ---- Eraser and lasso over the non-ink kinds -------------------------------------------------------------------------------------------------------

  /** The ink eraser and lasso are the ink controller's. These listeners add the same gestures for markup, comments and text boxes, on the same container, so one pass acts on a mix. */
  private attachInkExtras(view: PageView): void {
    const container = view.inkEl;
    let loop: Point[] | null = null;
    let erasing = false;
    const allowed = (event: PointerEvent): boolean => {
      const state = this.state.get();
      return state.writable && inkPointerAllowed(event.pointerType, state.fingerOrMouse) && event.button === 0 && (event.pointerType !== 'mouse' || (event.buttons & 1) === 1);
    };
    const viewportPoint = (event: PointerEvent): Point => {
      const rect = view.event.element.getBoundingClientRect();
      return [event.clientX - rect.left, event.clientY - rect.top];
    };
    const eraseAt = (event: PointerEvent): void => {
      const transform = this.currentTransform(view);
      const radius = Math.max(6, 8 * (transform.scale / (CSS_UNITS * (view.geometry.userUnit ?? 1))));
      const ids = annotationsHitByEraser(this.layer.list(view.pageIndex), transform, viewportPoint(event), radius);
      if (ids.length === 0) return;
      this.write(() => { for (const id of ids) this.layer.delete(view.pageIndex, id); });
    };
    const down = (event: PointerEvent): void => {
      const tool = this.state.get().tool;
      if ((tool !== 'eraser' && tool !== 'lasso') || !allowed(event)) return;
      if (tool === 'eraser') {
        erasing = true;
        this.undoManager.stopCapturing();
        eraseAt(event);
      } else loop = [viewportPoint(event)];
    };
    const move = (event: PointerEvent): void => {
      if (erasing) eraseAt(event);
      else if (loop !== null) loop.push(viewportPoint(event));
    };
    const up = (event: PointerEvent): void => {
      if (erasing) {
        erasing = false;
        this.undoManager.stopCapturing();
        return;
      }
      const points = loop;
      loop = null;
      if (points === null) return;
      points.push(viewportPoint(event));
      const transform = this.currentTransform(view);
      const annotations = this.layer.list(view.pageIndex);
      const extent = Math.max(...points.map((p) => p[0])) - Math.min(...points.map((p) => p[0])) + Math.max(...points.map((p) => p[1])) - Math.min(...points.map((p) => p[1]));
      const ids = extent < 12 ? ((): string[] => { const hit = hitTestAnnotation(annotations, transform, points[0]!, 4); return hit === undefined ? [] : [hit.id]; })() : annotationsInLasso(annotations, transform, points);
      this.state.dispatch({ type: 'select', pageIndex: view.pageIndex, ids });
    };
    const cancel = (): void => {
      erasing = false;
      loop = null;
    };
    const boundary = (): void => this.undoManager.stopCapturing();
    container.addEventListener('pointerdown', boundary, true);
    container.addEventListener('pointerdown', down, true);
    container.addEventListener('pointermove', move, true);
    container.addEventListener('pointerup', up, true);
    container.addEventListener('pointerup', boundary, true);
    container.addEventListener('pointercancel', cancel, true);
    view.cleanups.push(() => {
      container.removeEventListener('pointerdown', boundary, true);
      container.removeEventListener('pointerdown', down, true);
      container.removeEventListener('pointermove', move, true);
      container.removeEventListener('pointerup', up, true);
      container.removeEventListener('pointerup', boundary, true);
      container.removeEventListener('pointercancel', cancel, true);
    });
  }
}

