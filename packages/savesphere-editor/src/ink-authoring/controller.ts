/**
 * Ink authoring on Pointer Events (PD-221, PD-223): one controller per ink container (the `inkBlock` node view now, an image overlay in
 * Milestone 972), framework-free and DOM-typed.
 *
 * What it does, per the plan and the Milestone 963 amendments:
 *  - the wet stroke is drawn IN THE POINTER HANDLER on a `desynchronized` 2D canvas over the dry SVG, from `getCoalescedEvents()` (read
 *    on every move) plus the `getPredictedEvents()` tail, tessellated with the savesphere-ink brush; `requestAnimationFrame` does dry-layer
 *    work only, in a loop that runs while the pen hovers or draws and for 1 s after it leaves;
 *  - a finished stroke is one transaction on the container's `InkStore` with the local origin (split at 12,000 points by the store), and the
 *    wet stroke is cleared one frame later, after the dry SVG has the stroke (no flash);
 *  - pen, highlighter, stroke eraser, partial eraser and lasso (move, resize, recolour, delete, copy, paste), undo and redo on a
 *    `Y.UndoManager` scoped to the local origin, shape snapping after a 500 ms hold, palm rejection, the "Draw with finger or mouse"
 *    toggle, the pen's eraser end and barrel button as a temporary eraser;
 *  - `touch-action: none` only while the container is drawing-capable (a pen was seen, or the finger toggle is on), so the editor scrolls otherwise.
 *
 * PHYSICAL-PASS OWED (PD-237; none of these can be tested with synthetic events, the CDP pen drops the eraser bit): the Windows pen's
 * eraser end (`buttons` 32, `button` 5), the barrel button, tilt and twist from real hardware, photon latency of the wet stroke, `desynchronized`
 * behaviour on the owner's GPU and display, forwarded one-finger scrolling over a drawing-capable block, and pinch zoom (not forwarded).
 */
import * as Y from 'yjs';
import {
  InkIndex,
  InkLimitError,
  InkRenderer,
  hitGeometry,
  multiply,
  parseInkColor,
  partialEraseStroke,
  scaling,
  selectionBounds,
  snapStroke,
  strokesHitByEraser,
  strokesInLasso,
  tessellateStroke,
  toHex6,
  translation,
  type InkBounds,
  type InkLimitReason,
  type InkPath,
  type InkPoint,
  type InkStatus,
  type InkStore,
  type Matrix,
  type PlacedStroke,
  type ShapeKind,
  type SnapResult,
  type Vec,
} from '@dude-devtools/savesphere-ink';
import { recognitionMapName } from '@dude-devtools/savesphere-doc';
import { convertInkSelectionToText, planConvertToText, type ConvertToTextEngine, type ConvertToTextPlan, type ConvertToTextResult } from '../ink-convert.js';
import { decideInput, effectiveTool, isDrawingTool, pointerKind, type InkToolName, type PenModifiers, type PointerKind } from './classify.js';
import { parseCssColor } from './contrast.js';
import { coalescedSamples, inkPointFromSample, predictedSamples, type ContainerFrame, type PointerSample } from './pointer-samples.js';
import type { InkAuthoringRegistry } from './registry.js';
import { FrameLoop, windowScheduler, type InkScheduler } from './scheduler.js';
import { SELECTION_HANDLE_SIZE, WetLayer } from './wet-layer.js';
import type { InkToolSettings, InkToolState } from './tool-state.js';

/** How long the pen must stay still at the end of a stroke to snap it to a shape (PD-223). */
export const SHAPE_SNAP_HOLD_MS = 500;
/** The pen counts as still while it stays within this many container units of where the hold began. */
export const SHAPE_SNAP_MOVE_THRESHOLD = 4;
/** Writing within this distance of the bottom edge grows the container; it grows to the pointer plus `GROW_STEP`. */
export const GROW_MARGIN = 40;
export const GROW_STEP = 160;
/** The tallest an ink block grows (the node attribute's own clamp). */
const DEFAULT_MAX_HEIGHT = 4000;
/** A lasso loop shorter than this (a tap) selects the stroke under it instead. */
const TAP_DISTANCE = 6;
const SELECTION_PAD = 6;
/** Extra stroke width counted as a hit when tapping to select. */
const TAP_HIT_RADIUS = 3;
export const PASTE_OFFSET = 16;

/** The one origin of every local ink write. A `Y.UndoManager` tracks exactly this, so remote and text edits are never undone from here. */
class InkLocalOrigin {
  readonly name = 'ink-authoring';
}
export const INK_LOCAL_ORIGIN: object = new InkLocalOrigin();

export interface InkLimitEvent {
  /** `full` is the check before a stroke starts; the others are the store's refusal of a finished stroke or paste. */
  readonly reason: InkLimitReason | 'full';
  readonly status: InkStatus;
}

export interface InkAuthoringState {
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  /** Strokes in the lasso selection. */
  readonly selectionCount: number;
  /** The shared ink clipboard has strokes. */
  readonly canPaste: boolean;
  /** This is the registry's active block (always true without a registry). */
  readonly active: boolean;
}

export type InkAuthoringMode = 'off' | 'pointer';

export interface InkAuthoringControllerOptions {
  /** The tool state shared by every block of the editor. */
  toolState: InkToolState;
  /**
   * `pointer`: this surface authors ink from Pointer Events (web and Electron). `off`: pen and highlighter drawing is native (the Android
   * wet layer, PD-222), so the controller never starts a stroke and never takes `touch-action`; eraser and lasso gestures stay possible
   * when the tool state selects them (Milestone 971 feeds it the native tool). Default `pointer`.
   */
  authoring?: InkAuthoringMode;
  registry?: InkAuthoringRegistry;
  scheduler?: InkScheduler;
  /** Whether the editor accepts edits right now (read-only, locked or incompatible notes return false). Default always. */
  isEnabled?: () => boolean;
  /**
   * Whether ink is switched on at all. The Android palette has an "ink mode" (its `ink-tool` message carries `active`): while it is off the container takes no pointer, no `touch-action`
   * and shows no hooks, so the note scrolls and selects as plain text. Default always on (the web toolbar has no such mode).
   */
  isActive?: () => boolean;
  /** The container's current height in CSS pixels (default `clientHeight`). */
  getHeight?: () => number;
  maxHeight?: number;
  /** The container should grow to this height (the host writes the node attribute). Called when writing near the bottom edge. */
  onGrow?: (height: number) => void;
  /** A limit stopped a stroke or paste: show "limit reached - continue in a new ink block" and let the host insert the block. */
  onLimit?: (event: InkLimitEvent) => void;
  onError?: (error: unknown) => void;
  /** Stroke ID source (default `crypto.randomUUID`). */
  newId?: () => string;
  /** Forward one-finger movement over a drawing-capable block to the nearest scrollable ancestor (default true). */
  forwardTouchScroll?: boolean;
  /**
   * A container whose own CSS transform is more than a scale (a PDF page shown rotated, Milestone 978) maps pointer positions itself: client coordinates to container units. Without it the
   * container's bounding box and size give the scale (an ink block, an image overlay).
   */
  mapClientPoint?: (clientX: number, clientY: number) => readonly [number, number] | null;
  /** The pixel ratio of the wet canvas (default the display's `devicePixelRatio`): a container shown zoomed in asks for more so the wet stroke stays sharp. */
  pixelRatio?: () => number;
}

/** An `InkStore` for authoring: local origin for undo tracking, and an ID source so strokes over 12,000 points are split instead of refused. */
export function createInkStoreOptions(newId: () => string, otherInkBytes?: () => number): { origin: object; newId: () => string; otherInkBytes?: () => number } {
  return { origin: INK_LOCAL_ORIGIN, newId, ...(otherInkBytes ? { otherInkBytes } : {}) };
}

export const defaultStrokeId = (): string => {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  return 'k' + Math.random().toString(36).slice(2) + Date.now().toString(36);
};

interface Base {
  readonly pointerId: number;
  readonly kind: PointerKind;
}
interface DrawGesture extends Base {
  readonly mode: 'draw';
  readonly tool: 'pen' | 'highlighter';
  readonly brush: InkToolSettings['pen']['brush'];
  readonly size: number;
  readonly color: string;
  /** The fill the wet stroke uses: `#rrggbb` (`auto` resolved to the container's text colour) and its opacity. */
  readonly hex: string;
  readonly opacity: number;
  readonly id: string;
  readonly startTime: number;
  readonly t0: number;
  readonly points: InkPoint[];
  predicted: InkPoint[];
  anchor: Vec;
  anchorIndex: number;
  snapTimer: unknown;
  snapped: SnapResult | null;
  snapTried: boolean;
}
interface EraseGesture extends Base {
  readonly mode: 'erase';
  readonly partial: boolean;
  readonly index: InkIndex;
  readonly radius: number;
  last: Vec | null;
  changed: boolean;
}
interface LassoGesture extends Base {
  readonly mode: 'lasso';
  readonly loop: Vec[];
}
interface MoveGesture extends Base {
  readonly mode: 'move' | 'scale';
  readonly start: Vec;
  readonly bounds: InkBounds;
  readonly strokes: PlacedStroke[];
  m: Matrix;
}
interface ScrollGesture extends Base {
  readonly mode: 'scroll';
  readonly scroller: { scrollTop: number };
  lastY: number;
}
type Gesture = DrawGesture | EraseGesture | LassoGesture | MoveGesture | ScrollGesture;

const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];
/** The pointer ID of the eraser gesture native forwards (a real `PointerEvent.pointerId` is never negative, so a DOM pointer can neither continue nor end it). */
const NATIVE_POINTER_ID = -1;

/** What `commitStroke` did with a stroke the native wet layer finished. */
export type InkCommitResult = 'ok' | 'read-only' | 'limit' | 'invalid' | 'missing-block';
const dist = (a: Vec, b: Vec): number => Math.hypot(a[0] - b[0], a[1] - b[1]);

function transformBounds(b: InkBounds, m: Matrix): InkBounds {
  const xs: number[] = [];
  const ys: number[] = [];
  for (const [x, y] of [
    [b.x0, b.y0],
    [b.x1, b.y0],
    [b.x1, b.y1],
    [b.x0, b.y1],
  ] as const) {
    xs.push(m[0] * x + m[2] * y + m[4]);
    ys.push(m[1] * x + m[3] * y + m[5]);
  }
  return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
}

export class InkAuthoringController {
  private store: InkStore | null = null;
  private undoManager: Y.UndoManager | null = null;
  /** The recognition record of the bound container: a change to it (the scheduler wrote text) re-evaluates "Convert to text". */
  private recordMap: Y.Map<unknown> | null = null;
  private gesture: Gesture | null = null;
  private selected: string[] = [];
  private readonly renderer: InkRenderer;
  private readonly wet: WetLayer;
  private readonly scheduler: InkScheduler;
  private readonly loop: FrameLoop;
  private readonly authoring: InkAuthoringMode;
  private readonly listeners = new Set<() => void>();
  private readonly cleanups: Array<() => void> = [];
  private readonly touchIds = new Set<number>();
  private hovering = false;
  private wetClearPending = false;
  private overlayDirty = false;
  private knownHeight = 0;
  private lastInkEventAt = -Infinity;
  private destroyed = false;
  private cachedTouchAction: boolean | null = null;
  /** The container's computed text colour (what `auto` ink and the overlays draw with), read once per gesture and frame, never per move. */
  private cssColorCache: string | null = null;

  constructor(
    readonly container: HTMLElement,
    private readonly options: InkAuthoringControllerOptions,
  ) {
    const view = container.ownerDocument.defaultView as (Window & typeof globalThis) | null;
    this.scheduler = options.scheduler ?? (view ? windowScheduler(view) : fallbackScheduler());
    this.authoring = options.authoring ?? 'pointer';
    this.renderer = new InkRenderer();
    this.wet = new WetLayer(container);
    this.loop = new FrameLoop(this.scheduler, () => this.onFrame());

    const on = <K extends keyof HTMLElementEventMap>(type: K, handler: (e: HTMLElementEventMap[K]) => void, passive = true): void => {
      container.addEventListener(type, handler as EventListener, { passive });
      this.cleanups.push(() => container.removeEventListener(type, handler as EventListener));
    };
    // pointerdown is not passive: it calls preventDefault for ink (no compatibility mouse events, no text selection).
    on('pointerdown', e => this.onPointerDown(e as PointerEvent), false);
    on('pointermove', e => this.onPointerMove(e as PointerEvent));
    on('pointerup', e => this.onPointerUp(e as PointerEvent));
    on('pointercancel', e => this.onPointerCancel(e as PointerEvent));
    on('pointerenter', e => this.onHover(e as PointerEvent));
    on('pointerover', e => this.onHover(e as PointerEvent));
    on('pointerleave', e => this.onPointerLeave(e as PointerEvent));
    // The pen's barrel button and a long press would open a context menu in the middle of a stroke.
    on('contextmenu', e => this.onContextMenu(e), false);

    const tracker = options.toolState.penTracker;
    this.cleanups.push(tracker.attach(container.ownerDocument));
    // A pen touching down anywhere drops a touch stroke that began first: it was a palm.
    this.cleanups.push(
      tracker.onPenDown(() => {
        if (this.gesture && this.gesture.kind === 'touch' && this.gesture.mode !== 'scroll') this.cancelGesture();
        else if (this.gesture?.mode === 'scroll') this.gesture = null;
      }),
    );
    this.cleanups.push(
      options.toolState.subscribe((now, before) => {
        if (now.tool !== before.tool && now.tool !== 'lasso') this.clearSelection();
        this.refresh();
      }),
    );
    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(() => this.syncWetSize());
      ro.observe(container);
      this.cleanups.push(() => ro.disconnect());
    }
    this.cleanups.push(options.registry?.register(this) ?? (() => undefined));
    this.refresh();
  }

  // ----- binding -----------------------------------------------------------------------------------------------------------

  /**
   * Bind to a container's store (build it with `createInkStoreOptions`, so writes carry the local origin), or unbind with null. Resets the
   * selection and the undo history, which belong to a container.
   */
  setStore(store: InkStore | null): void {
    if (store === this.store) return;
    this.cancelGesture();
    this.undoManager?.destroy();
    this.undoManager = null;
    this.store?.map.unobserveDeep(this.onMapChange);
    this.recordMap?.unobserve(this.onRecordChange);
    this.recordMap = null;
    this.store = store;
    this.selected = [];
    if (store) {
      // One undo step per user operation: captureTimeout is effectively infinite and `op` / gestures call stopCapturing at their edges.
      const um = new Y.UndoManager(store.map, { trackedOrigins: new Set<unknown>([INK_LOCAL_ORIGIN]), captureTimeout: 1e12 });
      const changed = (): void => this.notify();
      um.on('stack-item-added', changed);
      um.on('stack-item-popped', changed);
      um.on('stack-cleared', changed);
      this.undoManager = um;
      store.map.observeDeep(this.onMapChange);
      const blockId = this.blockId;
      if (blockId !== null) {
        this.recordMap = store.doc.getMap<unknown>(recognitionMapName(blockId));
        this.recordMap.observe(this.onRecordChange);
      }
    }
    this.refresh();
    this.notify();
  }

  /** Re-evaluate drawing capability: `touch-action`, the `data-ink-*` hooks for host CSS. Called on tool state changes; call it when the editor's editability changes. */
  refresh(): void {
    if (this.destroyed) return;
    const s = this.options.toolState.get();
    const capable = this.capable(s);
    // With native drawing (`off`) the WebView still runs the eraser and the lasso on pen events, and those need `touch-action: none` or the browser takes the drag as a pan.
    const touchNone = capable && (this.authoring === 'pointer' || !isDrawingTool(s.tool));
    if (touchNone !== this.cachedTouchAction) {
      this.cachedTouchAction = touchNone;
      if (touchNone) {
        this.container.style.setProperty('touch-action', 'none');
        this.container.setAttribute('data-touch-action', 'none');
      } else {
        this.container.style.removeProperty('touch-action');
        this.container.removeAttribute('data-touch-action');
      }
    }
    this.container.toggleAttribute('data-ink-drawing', capable && this.authoring === 'pointer');
    this.container.setAttribute('data-ink-tool', s.tool);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.cancelGesture();
    this.destroyed = true;
    this.loop.stop();
    for (const c of this.cleanups.splice(0)) c();
    this.store?.map.unobserveDeep(this.onMapChange);
    this.recordMap?.unobserve(this.onRecordChange);
    this.recordMap = null;
    this.undoManager?.destroy();
    this.undoManager = null;
    this.store = null;
    this.container.style.removeProperty('touch-action');
    this.container.removeAttribute('data-touch-action');
    this.container.removeAttribute('data-ink-drawing');
    this.container.removeAttribute('data-ink-tool');
    this.wet.destroy();
    this.listeners.clear();
  }

  // ----- state, history, subscription --------------------------------------------------------------------------------------

  getState(): InkAuthoringState {
    const um = this.undoManager;
    return {
      canUndo: !!um && um.undoStack.length > 0,
      canRedo: !!um && um.redoStack.length > 0,
      selectionCount: this.selected.length,
      canPaste: this.options.toolState.clipboard.length > 0,
      active: !this.options.registry || this.options.registry.active() === this,
    };
  }

  get canUndo(): boolean {
    return this.getState().canUndo;
  }
  get canRedo(): boolean {
    return this.getState().canRedo;
  }

  /** Subscribe to undo, redo and selection changes. Returns the unsubscribe function. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const l of [...this.listeners]) l();
    if (this.options.registry?.active() === this) this.options.registry.emit();
  }

  undo(): boolean {
    this.cancelGesture();
    const done = this.undoManager?.undo() != null;
    if (done) this.afterHistory();
    return done;
  }

  redo(): boolean {
    this.cancelGesture();
    const done = this.undoManager?.redo() != null;
    if (done) this.afterHistory();
    return done;
  }

  private afterHistory(): void {
    this.pruneSelection();
    this.requestOverlay();
    this.notify();
  }

  /** Run one logical user operation as one undo step (its transactions, such as the 500-stroke chunks, merge). */
  private op<T>(fn: () => T): T {
    const um = this.undoManager;
    um?.stopCapturing();
    try {
      return fn();
    } finally {
      um?.stopCapturing();
    }
  }

  // ----- selection (lasso) -------------------------------------------------------------------------------------------------

  selection(): readonly string[] {
    return this.selected;
  }

  selectionBounds(): InkBounds | undefined {
    return selectionBounds(this.selectedStrokes());
  }

  private selectedStrokes(): PlacedStroke[] {
    const store = this.store;
    if (!store) return [];
    const out: PlacedStroke[] = [];
    for (const id of this.selected) {
      const s = store.get(id);
      if (s) out.push(s);
    }
    return out;
  }

  /**
   * Select strokes by ID (ignores IDs the container no longer has). A lasso selection holds stroke IDs, and a partial erase or a
   * concurrent erase removes a stroke and adds its surviving pieces as NEW strokes (PD-219): the pieces are not in the selection, and
   * a remote move of the original does not move them. The selection is pruned to the strokes that still exist whenever the container changes.
   */
  select(ids: readonly string[]): void {
    const store = this.store;
    this.selected = store ? ids.filter(id => store.has(id)) : [];
    this.requestOverlay();
    this.notify();
  }

  selectAll(): void {
    this.select(this.store?.ids() ?? []);
  }

  clearSelection(): void {
    if (this.selected.length === 0) return;
    this.selected = [];
    this.requestOverlay();
    this.notify();
  }

  private pruneSelection(): void {
    const store = this.store;
    if (!store || this.selected.length === 0) return;
    const kept = this.selected.filter(id => store.has(id));
    if (kept.length !== this.selected.length) {
      this.selected = kept;
      this.notify();
    }
  }

  private readonly onMapChange = (): void => {
    this.pruneSelection();
    if (this.selected.length > 0) this.requestOverlay();
  };

  /** Apply a transform to the selection (written in transactions of 500 strokes, one undo step). */
  transformSelection(m: Matrix): boolean {
    const store = this.store;
    const ids = this.selected.filter(id => store?.has(id));
    if (!store || ids.length === 0) return false;
    try {
      this.op(() => store.transform(ids, m));
    } catch (error) {
      this.options.onError?.(error);
      return false;
    }
    this.requestOverlay();
    return true;
  }

  moveSelection(dx: number, dy: number): boolean {
    return this.transformSelection(translation(dx, dy));
  }

  /** Uniform resize about the selection's top-left corner. */
  scaleSelection(factor: number): boolean {
    const b = this.selectionBounds();
    if (!b || !Number.isFinite(factor) || factor <= 0) return false;
    return this.transformSelection(scaling(factor, factor, b.x0, b.y0));
  }

  recolourSelection(color: string): boolean {
    const store = this.store;
    const ids = this.selected.filter(id => store?.has(id));
    if (!store || ids.length === 0) return false;
    try {
      this.op(() => store.recolour(ids, color));
    } catch (error) {
      this.options.onError?.(error);
      return false;
    }
    return true;
  }

  deleteSelection(): boolean {
    const store = this.store;
    const ids = this.selected.filter(id => store?.has(id));
    if (!store || ids.length === 0) return false;
    this.op(() => store.erase(ids));
    this.selected = [];
    this.requestOverlay();
    this.notify();
    return true;
  }

  // ----- convert to text (Milestone 974) ---------------------------------------------------------------------------------

  /** What "Convert to text" would do for the lasso selection now, and why not when it cannot (see `planConvertToText`). Never writes. */
  convertToTextPlan(engine: ConvertToTextEngine = 'ready'): ConvertToTextPlan {
    const store = this.store;
    if (!store) return planConvertToText(null, null, [], engine);
    return planConvertToText(store.doc, this.blockId, this.selected, engine);
  }

  /**
   * Insert the recognized text of the selection as a paragraph after this container and delete the selected strokes, as ONE undo step of this controller's undo manager (the content fragment
   * joins its scope the first time). Nothing is written, and the refusal says why, when the plan is not available.
   */
  convertSelectionToText(engine: ConvertToTextEngine = 'ready'): ConvertToTextResult {
    const store = this.store;
    if (!store || !this.isEnabled()) return { ok: false, reason: 'no-block', message: 'The note cannot be edited right now.' };
    const um = this.undoManager;
    um?.stopCapturing();
    let result: ConvertToTextResult;
    try {
      result = convertInkSelectionToText(store.doc, this.blockId, this.selected, { origin: INK_LOCAL_ORIGIN, engine, undoManager: um });
    } catch (error) {
      this.options.onError?.(error);
      return { ok: false, reason: 'detached', message: 'Converting to text failed.' };
    } finally {
      um?.stopCapturing();
    }
    if (result.ok) {
      this.selected = [];
      this.requestOverlay();
      this.notify();
    }
    return result;
  }

  private readonly onRecordChange = (): void => {
    if (this.selected.length > 0) this.notify();
  };

  /** Copy the selection to the shared ink clipboard. Returns how many strokes were copied. */
  copySelection(): number {
    const strokes = this.selectedStrokes();
    this.options.toolState.setClipboard(strokes);
    this.notify();
    return strokes.length;
  }

  /**
   * Paste the shared clipboard here as new strokes (new IDs, on top, offset by `offset`, 400 strokes per transaction) and select them.
   * Returns how many were pasted; a limit stops the paste and calls `onLimit`.
   */
  pasteSelection(offset: { x: number; y: number } = { x: PASTE_OFFSET, y: PASTE_OFFSET }): number {
    const store = this.store;
    const clip = this.options.toolState.clipboard;
    if (!store || clip.length === 0 || !this.isEnabled()) return 0;
    const now = this.scheduler.epochMs();
    const first = Math.min(...clip.map(s => s.startTime));
    const shift = translation(offset.x, offset.y);
    const strokes = clip.map(s => {
      const copy: PlacedStroke = { ...s, id: this.newId(), startTime: now + (s.startTime - first) };
      copy.transform = multiply(s.transform ?? IDENTITY, shift);
      return copy;
    });
    try {
      const ids = this.op(() => store.addMany(strokes));
      this.selected = ids;
      this.requestOverlay();
      this.notify();
      return strokes.length;
    } catch (error) {
      this.failed(error);
      return 0;
    }
  }

  // ----- strokes and gestures from the Android wet layer (PD-222, Milestone 971) -------------------------------------------------

  /** The block ID of this container (the node view writes it as `data-block-id`), or null. */
  get blockId(): string | null {
    return this.container.getAttribute('data-block-id');
  }

  /**
   * Container units per CSS pixel on each axis: 1 for an ink block, the natural width over the rendered width for an image overlay (laid out at the picture's natural size and scaled down).
   * The Android wet layer works in CSS pixels of the rect the page reported, so a stroke it finished is multiplied by this before it is stored.
   */
  containerScale(): { readonly x: number; readonly y: number } {
    const frame = this.frame();
    return { x: frame.scaleX, y: frame.scaleY };
  }

  /**
   * Commit a stroke the native wet layer finished: one undo step on this container's history, the same write as a stroke drawn here. The stroke is not drawn on the wet canvas (native
   * drew it); the node view paints it dry. Returns why it was refused, if it was.
   */
  commitStroke(stroke: PlacedStroke): InkCommitResult {
    const store = this.store;
    if (this.destroyed || !store) return 'missing-block';
    if (!this.isEnabled()) return 'read-only';
    try {
      this.op(() => store.add(stroke));
    } catch (error) {
      this.failed(error);
      return error instanceof InkLimitError ? 'limit' : 'invalid';
    }
    this.options.registry?.setActive(this);
    this.notify();
    return 'ok';
  }

  /**
   * The temporary eraser of the stylus side button on the Android wet layer: native cannot erase (it holds no document), so it forwards the gesture's samples (container units) and the
   * WebView erases here. `down` starts the gesture (the stroke eraser, or the partial eraser when that is the selected tool), `move` and `up` extend it, `up` and `cancel` end it.
   */
  nativeEraser(phase: 'down' | 'move' | 'up' | 'cancel', points: readonly Vec[]): void {
    if (this.destroyed || !this.store) return;
    if (phase === 'down') {
      if (!this.isEnabled()) return;
      if (this.gesture) this.cancelGesture();
      const settings = this.options.toolState.get();
      this.options.registry?.setActive(this);
      this.clearSelection();
      this.undoManager?.stopCapturing();
      const g: EraseGesture = { mode: 'erase', kind: 'pen', pointerId: NATIVE_POINTER_ID, partial: settings.tool === 'partial-eraser', index: new InkIndex(this.store.strokes()), radius: settings.eraserRadius, last: null, changed: false };
      this.gesture = g;
      if (points.length > 0) this.eraseAlong(g, [...points]);
      return;
    }
    const g = this.gesture;
    if (!g || g.mode !== 'erase' || g.pointerId !== NATIVE_POINTER_ID) return;
    if (phase === 'cancel') return this.cancelGesture();
    if (points.length > 0) this.eraseAlong(g, [...points]);
    if (phase === 'move') return;
    this.gesture = null;
    this.undoManager?.stopCapturing();
    if (g.changed) this.notify();
  }

  // ----- pointer handling --------------------------------------------------------------------------------------------------

  private isEnabled(): boolean {
    return !this.destroyed && (this.options.isEnabled?.() ?? true);
  }

  private capable(s: InkToolSettings): boolean {
    return this.isEnabled() && (this.options.isActive?.() ?? true) && this.store !== null && (s.penDetected || s.drawWithFingerOrMouse);
  }

  private newId(): string {
    return (this.options.newId ?? defaultStrokeId)();
  }

  private frame(): ContainerFrame {
    const r = this.container.getBoundingClientRect();
    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    return {
      left: r.left + this.container.clientLeft,
      top: r.top + this.container.clientTop,
      scaleX: r.width > 0 && w > 0 ? w / r.width : 1,
      scaleY: r.height > 0 && h > 0 ? h / r.height : 1,
      ...(this.options.mapClientPoint ? { map: this.options.mapClientPoint } : {}),
    };
  }

  private cssColor(): string {
    if (this.cssColorCache !== null) return this.cssColorCache;
    const view = this.container.ownerDocument.defaultView;
    const value = view ? view.getComputedStyle(this.container).color : '';
    this.cssColorCache = value || '#000000';
    return this.cssColorCache;
  }

  private cssColorHex(): string {
    const c = parseCssColor(this.cssColor());
    return c ? toHex6({ ...c }) : '#000000';
  }

  private touchActionNone(): boolean {
    return this.cachedTouchAction === true;
  }

  private updateLoop(): void {
    this.loop.setActive(this.hovering || this.gesture !== null);
  }

  private syncWetSize(): void {
    if (this.destroyed || !this.wet.canvas) return;
    const view = this.container.ownerDocument.defaultView;
    this.wet.resize(this.container.clientWidth, this.container.clientHeight, this.options.pixelRatio?.() ?? view?.devicePixelRatio ?? 1);
  }

  private onHover(e: PointerEvent): void {
    if (this.destroyed) return;
    this.refresh();
    if (e.pointerType !== 'pen') return;
    this.hovering = true;
    this.updateLoop();
  }

  private onPointerLeave(e: PointerEvent): void {
    if (e.pointerType === 'pen' && !this.gesture) {
      this.hovering = false;
      this.updateLoop();
    }
  }

  private onContextMenu(e: Event): void {
    if (this.gesture || (this.capable(this.options.toolState.get()) && this.options.toolState.penTracker.isActive())) e.preventDefault();
  }

  /** Whether ProseMirror should leave this DOM event alone (a node view's `stopEvent`): the pointer is inking, or its compatibility events follow an ink pointer. */
  owns(event: Event): boolean {
    if (this.destroyed || !this.store) return false;
    if (this.gesture) return true;
    const pe = event as Partial<PointerEvent>;
    if (typeof pe.pointerType === 'string' && event.type.startsWith('pointer')) {
      const s = this.options.toolState.get();
      if (!this.capable(s)) return false;
      const d = decideInput({
        kind: pointerKind(pe.pointerType),
        buttons: pe.buttons ?? 0,
        button: pe.button ?? 0,
        drawWithFingerOrMouse: s.drawWithFingerOrMouse,
        penActive: this.options.toolState.penTracker.isActive(),
        otherTouches: this.touchIds.size,
        isPrimary: pe.isPrimary,
      });
      return d.action === 'ink' && !(this.authoring === 'off' && isDrawingTool(effectiveTool(s.tool, d.modifiers)));
    }
    // mousedown, touchstart, click, dragstart: the compatibility events after an ink pointer.
    return /^(mouse|touch|click|dblclick|drag)/.test(event.type) && this.scheduler.now() - this.lastInkEventAt < 500;
  }

  private onPointerDown(e: PointerEvent): void {
    if (!this.isEnabled() || !this.store || !(this.options.isActive?.() ?? true)) return;
    const kind = pointerKind(e.pointerType);
    const tracker = this.options.toolState.penTracker;
    const s = this.options.toolState.get();
    const otherTouches = [...this.touchIds].filter(id => id !== e.pointerId).length;
    if (kind === 'touch') this.touchIds.add(e.pointerId);

    const decision = decideInput({
      kind,
      buttons: e.buttons,
      button: e.button,
      drawWithFingerOrMouse: s.drawWithFingerOrMouse,
      penActive: tracker.isActive(),
      otherTouches,
      isPrimary: e.isPrimary,
    });
    if (decision.action === 'ignore') return;
    if (decision.action === 'page') {
      // A second finger ends a one-finger stroke or scroll: the page's pan and zoom takes over.
      if (decision.reason === 'multi-touch' && this.gesture && this.gesture.kind === 'touch') this.cancelGesture();
      else if (kind === 'touch' && !this.gesture) this.startTouchScroll(e);
      return;
    }
    const tool = effectiveTool(s.tool, decision.modifiers);
    if (this.authoring === 'off' && isDrawingTool(tool)) return;

    if (this.gesture) this.cancelGesture();
    e.preventDefault();
    this.lastInkEventAt = this.scheduler.now();
    try {
      this.container.setPointerCapture?.(e.pointerId);
    } catch {
      // the pointer is already gone; the gesture ends with its pointerup or pointercancel
    }
    this.options.registry?.setActive(this);
    this.cssColorCache = null;
    this.syncWetSize();
    this.knownHeight = this.options.getHeight?.() ?? this.container.clientHeight;
    this.begin(e, kind, tool, decision.modifiers, s);
    this.updateLoop();
  }

  private begin(e: PointerEvent, kind: PointerKind, tool: InkToolName, _modifiers: PenModifiers, settings: InkToolSettings): void {
    const store = this.store!;
    const frame = this.frame();
    const base = { pointerId: e.pointerId, kind } as const;
    switch (tool) {
      case 'pen':
      case 'highlighter': {
        const status = store.status();
        if (status.full) {
          this.options.onLimit?.({ reason: 'full', status });
          return;
        }
        if (this.selected.length > 0) this.clearSelection();
        const b = settings[tool];
        const p = inkPointFromSample(e, frame, e.timeStamp, 0);
        const fill = parseInkColor(b.color, this.cssColorHex());
        const g: DrawGesture = {
          ...base,
          mode: 'draw',
          tool,
          brush: b.brush,
          size: b.size,
          color: b.color,
          hex: toHex6(fill),
          opacity: fill.a,
          id: this.newId(),
          startTime: this.scheduler.epochMs(),
          t0: e.timeStamp,
          points: [{ ...p, t: 0 }],
          predicted: [],
          anchor: [p.x, p.y],
          anchorIndex: 0,
          snapTimer: null,
          snapped: null,
          snapTried: false,
        };
        this.wet.clear();
        this.wetClearPending = false;
        this.gesture = g;
        this.armSnap(g);
        this.paintWet(g);
        this.maybeGrow(p.y);
        return;
      }
      case 'eraser':
      case 'partial-eraser': {
        const p = inkPointFromSample(e, frame, e.timeStamp);
        this.undoManager?.stopCapturing();
        const g: EraseGesture = { ...base, mode: 'erase', partial: tool === 'partial-eraser', index: new InkIndex(store.strokes()), radius: settings.eraserRadius, last: null, changed: false };
        this.gesture = g;
        this.eraseAlong(g, [[p.x, p.y]]);
        return;
      }
      case 'lasso': {
        const p = inkPointFromSample(e, frame, e.timeStamp);
        const at: Vec = [p.x, p.y];
        const box = this.selectionBounds();
        if (box && this.selected.length > 0) {
          const handle = Math.hypot(at[0] - box.x1, at[1] - box.y1) <= SELECTION_HANDLE_SIZE + SELECTION_PAD;
          const inside = at[0] >= box.x0 - SELECTION_PAD && at[0] <= box.x1 + SELECTION_PAD && at[1] >= box.y0 - SELECTION_PAD && at[1] <= box.y1 + SELECTION_PAD;
          if (handle || inside) {
            const strokes = this.selectedStrokes();
            this.gesture = { ...base, mode: handle ? 'scale' : 'move', start: at, bounds: box, strokes, m: IDENTITY };
            this.hideDry(new Set(this.selected));
            return;
          }
        }
        this.clearSelection();
        this.gesture = { ...base, mode: 'lasso', loop: [at] };
        return;
      }
    }
  }

  private onPointerMove(e: PointerEvent): void {
    if (this.destroyed) return;
    const g = this.gesture;
    if (!g || g.pointerId !== e.pointerId) {
      if (e.pointerType === 'pen') {
        this.hovering = true;
        this.updateLoop();
      }
      return;
    }
    this.lastInkEventAt = this.scheduler.now();
    switch (g.mode) {
      case 'scroll': {
        g.scroller.scrollTop -= e.clientY - g.lastY;
        g.lastY = e.clientY;
        return;
      }
      case 'draw':
        return this.drawMove(g, e);
      case 'erase': {
        const frame = this.frame();
        const path: Vec[] = coalescedSamples(e).map(s => {
          const p = inkPointFromSample(s, frame, e.timeStamp);
          return [p.x, p.y] as Vec;
        });
        return this.eraseAlong(g, path);
      }
      case 'lasso': {
        const frame = this.frame();
        for (const s of coalescedSamples(e)) {
          const p = inkPointFromSample(s, frame, e.timeStamp);
          g.loop.push([p.x, p.y]);
        }
        this.wet.clear();
        this.wet.loop(g.loop, this.cssColor());
        return;
      }
      case 'move':
      case 'scale': {
        const p = inkPointFromSample(e, this.frame(), e.timeStamp);
        if (g.mode === 'move') g.m = translation(p.x - g.start[0], p.y - g.start[1]);
        else {
          const w = Math.max(1, g.bounds.x1 - g.bounds.x0);
          const h = Math.max(1, g.bounds.y1 - g.bounds.y0);
          const f = Math.min(10, Math.max(0.1, ((p.x - g.bounds.x0) / w + (p.y - g.bounds.y0) / h) / 2));
          g.m = scaling(f, f, g.bounds.x0, g.bounds.y0);
        }
        this.paintTransformPreview(g);
        return;
      }
    }
  }

  private onPointerUp(e: PointerEvent): void {
    this.touchIds.delete(e.pointerId);
    if (this.destroyed) return;
    const g = this.gesture;
    if (!g || g.pointerId !== e.pointerId) return;
    this.lastInkEventAt = this.scheduler.now();
    try {
      this.container.releasePointerCapture?.(e.pointerId);
    } catch {
      // already released
    }
    this.gesture = null;
    switch (g.mode) {
      case 'scroll':
        break;
      case 'draw':
        this.finishDraw(g, e);
        break;
      case 'erase':
        this.undoManager?.stopCapturing();
        this.wet.clear();
        if (g.changed) this.notify();
        break;
      case 'lasso':
        this.finishLasso(g);
        break;
      case 'move':
      case 'scale':
        this.finishTransform(g);
        break;
    }
    this.updateLoop();
  }

  private onPointerCancel(e: PointerEvent): void {
    this.touchIds.delete(e.pointerId);
    const g = this.gesture;
    if (g && g.pointerId === e.pointerId) this.cancelGesture();
  }

  /** Drop the gesture in progress without committing anything. */
  cancelGesture(): void {
    const g = this.gesture;
    if (!g) return;
    this.gesture = null;
    if (g.mode === 'draw') this.scheduler.clearTimeout(g.snapTimer);
    if (g.mode === 'erase') this.undoManager?.stopCapturing();
    this.wet.clear();
    this.requestOverlay();
    this.updateLoop();
  }

  // ----- drawing -----------------------------------------------------------------------------------------------------------

  private drawMove(g: DrawGesture, e: PointerEvent): void {
    if (g.snapped) return;
    const frame = this.frame();
    for (const s of coalescedSamples(e)) this.appendSample(g, s, frame, false);
    g.predicted = predictedSamples(e).map(s => this.pointFor(g, s, frame));
    const last = g.points[g.points.length - 1]!;
    if (dist([last.x, last.y], g.anchor) > SHAPE_SNAP_MOVE_THRESHOLD) {
      g.anchor = [last.x, last.y];
      g.anchorIndex = g.points.length - 1;
      g.snapTried = false;
      this.armSnap(g);
    }
    this.paintWet(g);
    this.maybeGrow(last.y);
  }

  private pointFor(g: DrawGesture, s: PointerSample, frame: ContainerFrame): InkPoint {
    const prev = g.points[g.points.length - 1];
    return inkPointFromSample(s, frame, g.t0, prev?.t ?? 0);
  }

  /** Append a sample unless it carries no new information (same position and pressure as the last point). Returns whether it was added. */
  private appendSample(g: DrawGesture, s: PointerSample, frame: ContainerFrame, positionOnly: boolean): boolean {
    const p = this.pointFor(g, s, frame);
    const last = g.points[g.points.length - 1]!;
    if (p.x === last.x && p.y === last.y && (positionOnly || p.pressure === last.pressure)) return false;
    g.points.push(p);
    return true;
  }

  private armSnap(g: DrawGesture): void {
    this.scheduler.clearTimeout(g.snapTimer);
    g.snapTimer = null;
    if (!this.options.toolState.get().shapeSnapping) return;
    g.snapTimer = this.scheduler.setTimeout(() => this.trySnap(g), SHAPE_SNAP_HOLD_MS);
  }

  /** The pen held still for 500 ms: fit the stroke so far (up to where the hold began) to a shape; freehand when the fit misses. */
  private trySnap(g: DrawGesture): void {
    g.snapTimer = null;
    if (this.gesture !== g || g.snapped || g.snapTried) return;
    g.snapTried = true;
    const kept = g.points.slice(0, g.anchorIndex + 1);
    if (kept.length < 3) return;
    const result = snapStroke({ points: kept }, { tol: 1 });
    if (!result) return;
    g.snapped = result;
    g.predicted = [];
    this.paintWet(g);
  }

  private paintWet(g: DrawGesture): void {
    const pts = g.snapped ? g.snapped.points : g.predicted.length > 0 ? g.points.concat(g.predicted) : g.points;
    const { outlines } = tessellateStroke({ brush: g.brush, size: g.size, points: pts });
    const path: InkPath = { id: g.id, outlines, color: g.hex, opacity: g.opacity, bounds: [0, 0, 0, 0] };
    this.wet.clear();
    this.wet.paths([path]);
  }

  private maybeGrow(y: number): void {
    const onGrow = this.options.onGrow;
    const max = this.options.maxHeight ?? DEFAULT_MAX_HEIGHT;
    if (!onGrow || this.knownHeight <= 0 || this.knownHeight >= max || y < this.knownHeight - GROW_MARGIN) return;
    const next = Math.min(max, Math.ceil(y + GROW_STEP));
    if (next <= this.knownHeight) return;
    this.knownHeight = next;
    onGrow(next);
    this.syncWetSize();
    const g = this.gesture;
    if (g?.mode === 'draw') this.paintWet(g);
  }

  private finishDraw(g: DrawGesture, e: PointerEvent): void {
    this.scheduler.clearTimeout(g.snapTimer);
    if (!g.snapped) this.appendSample(g, e, this.frame(), true);
    const stroke: PlacedStroke = {
      id: g.id,
      tool: g.tool,
      brush: g.brush,
      size: g.size,
      color: g.color,
      startTime: g.startTime,
      points: g.snapped ? g.snapped.points : g.points,
      ...(g.snapped ? { shape: g.snapped.shape satisfies ShapeKind } : {}),
    };
    const store = this.store;
    if (!store || !this.isEnabled()) return this.wet.clear();
    try {
      this.op(() => store.add(stroke));
    } catch (error) {
      this.wet.clear();
      return this.failed(error);
    }
    // The store write notified the node view, which redraws the dry SVG in a microtask; the wet copy goes in the next frame, so the stroke is never absent.
    this.wetClearPending = true;
    this.loop.request();
    this.notify();
  }

  private failed(error: unknown): void {
    if (error instanceof InkLimitError) this.options.onLimit?.({ reason: error.reason, status: this.store!.status() });
    else this.options.onError?.(error);
  }

  // ----- erasing -----------------------------------------------------------------------------------------------------------

  private eraseAlong(g: EraseGesture, points: Vec[]): void {
    const store = this.store;
    if (!store) return;
    const path = g.last ? [g.last, ...points] : points;
    g.last = points[points.length - 1]!;
    const ids = strokesHitByEraser(g.index, path, g.radius).filter(id => store.has(id));
    if (ids.length === 0) return;
    if (!g.partial) {
      store.erase(ids);
      g.changed = true;
      return;
    }
    try {
      for (const id of ids) {
        const stroke = store.get(id);
        if (!stroke) continue;
        const result = partialEraseStroke(stroke, path, g.radius, () => this.newId());
        if (result.kind === 'none') continue;
        if (result.kind === 'erased') store.erase([id]);
        else {
          const written = store.partialErase(id, result.pieces);
          for (const w of written) {
            const piece = store.get(w);
            if (piece) g.index.insert(hitGeometry(piece));
          }
        }
        g.changed = true;
      }
    } catch (error) {
      this.failed(error);
    }
  }

  // ----- lasso -------------------------------------------------------------------------------------------------------------

  private finishLasso(g: LassoGesture): void {
    const store = this.store;
    this.wet.clear();
    if (!store) return;
    const index = new InkIndex(store.strokes());
    const xs = g.loop.map(p => p[0]);
    const ys = g.loop.map(p => p[1]);
    const extent = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
    // A tap selects the stroke under it; a loop selects the strokes mostly inside it.
    const ids = extent < TAP_DISTANCE ? this.topmostAt(index, g.loop[0]!) : strokesInLasso(index, g.loop);
    this.selected = ids;
    this.requestOverlay();
    this.notify();
  }

  /** The stroke drawn last (on top) among those under a point. */
  private topmostAt(index: InkIndex, at: Vec): string[] {
    const store = this.store!;
    const hit = strokesHitByEraser(index, [at], TAP_HIT_RADIUS)
      .map(id => store.get(id))
      .filter((s): s is PlacedStroke => !!s)
      .sort((a, b) => a.startTime - b.startTime || (a.id < b.id ? -1 : 1));
    return hit.length > 0 ? [hit[hit.length - 1]!.id] : [];
  }

  private paintTransformPreview(g: MoveGesture): void {
    const color = this.cssColorHex();
    const moved = g.strokes.map(s => ({ ...s, transform: multiply(s.transform ?? IDENTITY, g.m) }));
    this.wet.clear();
    this.wet.paths(this.renderer.paths(moved, { autoColor: color }));
    this.wet.selection(transformBounds(g.bounds, g.m), this.cssColor());
  }

  private finishTransform(g: MoveGesture): void {
    const moved = Math.hypot(g.m[4], g.m[5]) > 0.5 || Math.abs(g.m[0] - 1) > 0.001;
    if (moved && this.transformSelection(g.m)) {
      // The dry SVG has the new place after the microtask; the preview and the hidden originals go in the next frame.
      this.wetClearPending = true;
      this.loop.request();
    } else {
      this.wet.clear();
      this.requestOverlay();
    }
    this.showDry();
  }

  // ----- dry-layer work, in the frame loop ---------------------------------------------------------------------------------

  private requestOverlay(): void {
    this.overlayDirty = true;
    this.loop.request();
  }

  private onFrame(): void {
    if (this.destroyed) return;
    this.cssColorCache = null;
    if (this.wetClearPending || this.overlayDirty) {
      this.wetClearPending = false;
      this.overlayDirty = false;
      if (!this.gesture || this.gesture.mode === 'scroll' || this.gesture.mode === 'erase') {
        this.syncWetSize();
        this.wet.clear();
        this.showDry();
        const box = this.selected.length > 0 ? this.selectionBounds() : undefined;
        if (box) this.wet.selection(box, this.cssColor());
      }
    }
  }

  /** Hide the dry paths of strokes being dragged (their moving copy is on the wet canvas). */
  private hideDry(ids: ReadonlySet<string>): void {
    for (const el of this.container.querySelectorAll<SVGElement>('path[data-stroke-id]')) {
      if (ids.has(el.getAttribute('data-stroke-id') ?? '')) el.style.visibility = 'hidden';
    }
  }

  private showDry(): void {
    for (const el of this.container.querySelectorAll<SVGElement>('path[data-stroke-id]')) if (el.style.visibility === 'hidden') el.style.visibility = '';
  }

  // ----- touch scroll forwarding -------------------------------------------------------------------------------------------

  /**
   * A drawing-capable block has `touch-action: none`, which also stops the browser scrolling from a finger that is not drawing. So a
   * one-finger move that is the page's (finger toggle off, no pen near) is forwarded to the nearest scrollable ancestor by hand.
   */
  private startTouchScroll(e: PointerEvent): void {
    if (!this.touchActionNone() || this.options.forwardTouchScroll === false) return;
    const scroller = this.scrollParent();
    if (!scroller) return;
    this.gesture = { mode: 'scroll', pointerId: e.pointerId, kind: 'touch', scroller, lastY: e.clientY };
  }

  private scrollParent(): { scrollTop: number } | null {
    const view = this.container.ownerDocument.defaultView;
    for (let el = this.container.parentElement; el; el = el.parentElement) {
      const overflow = view?.getComputedStyle(el).overflowY;
      if ((overflow === 'auto' || overflow === 'scroll') && el.scrollHeight > el.clientHeight) return el;
    }
    return this.container.ownerDocument.scrollingElement;
  }
}

function fallbackScheduler(): InkScheduler {
  return {
    now: () => Date.now(),
    epochMs: () => Date.now(),
    requestFrame: cb => setTimeout(cb, 16) as unknown as number,
    cancelFrame: h => clearTimeout(h),
    setTimeout: (cb, ms) => setTimeout(cb, ms),
    clearTimeout: h => clearTimeout(h as ReturnType<typeof setTimeout>),
  };
}
