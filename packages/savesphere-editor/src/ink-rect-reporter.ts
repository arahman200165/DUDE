import type { ToNativeMessage } from './bridge.js';

export type InkRectMessage = Extract<ToNativeMessage, { type: 'ink-rect' }>;

/** A frame-callback seam, so a spec drives the throttle by hand. */
export interface RectFrameScheduler {
  request(callback: () => void): unknown;
  cancel(handle: unknown): void;
}

export interface InkRectReporterOptions {
  /** The editor's root element: ink containers are `[data-ink-block][data-block-id]` and the overlays of images, `[data-image-ink][data-block-id]`, inside it. */
  readonly root: HTMLElement;
  /** Deliver one `ink-rect` message to native. */
  readonly report: (message: InkRectMessage) => void;
  /** Whether native should have a rect now: the palette's ink mode is on and the note is writable. When false the reporter hides the rect. */
  readonly isActive: () => boolean;
  /** The block the user last wrote in (the registry's active block), preferred over the largest visible one. */
  readonly preferredBlockId?: () => string | null;
  readonly win?: Window & typeof globalThis;
  readonly frames?: RectFrameScheduler;
}

/** An ink block, or the ink overlay of an image (its rect is the overlay's RENDERED rect: the overlay is laid out at the picture's natural size and scaled with a CSS transform). */
const BLOCKS = '[data-ink-block][data-block-id], [data-image-ink][data-block-id]';
/** What a pen hover names a block by: the containers above, or an image's figure (the overlay takes no pointer until it is armed, so the hover lands on the picture). */
const HOVER_TARGETS = `${BLOCKS}, figure[data-image][data-block-id]`;
const round = (value: number, digits = 2): number => {
  const k = 10 ** digits;
  return Math.round(value * k) / k;
};

/**
 * Reports the rect of the ink container the pen would write into (PD-222), in the WebView's CSS pixels relative to the visual viewport, plus the effective scale (device pixel ratio times the
 * pinch zoom), so native maps it to view pixels with one multiplication. It reports on every scroll (of any element), resize (window and visual viewport), zoom and layout change, rAF-throttled and only
 * when the value changed, and reports `visible: false` once when no block is under the pen's reach or ink is off.
 *
 * Which block: the one a pen hovered most recently (a pen hover over a block is the earliest sign of where the stroke will start), else the block the user last wrote in, else the block with the most
 * visible area. Android's pen hover reaches the page, so a hover over another block moves the rect before the pen touches down.
 */
export class InkRectReporter {
  private readonly win: Window & typeof globalThis;
  private readonly frames: RectFrameScheduler;
  private readonly cleanups: Array<() => void> = [];
  private handle: unknown = null;
  private scheduled = false;
  private destroyed = false;
  private hovered: string | null = null;
  private lastKey: string | null = null;
  private lastBlockId: string | null = null;
  private lastVisible = false;
  private chosen: string | null = null;

  constructor(private readonly options: InkRectReporterOptions) {
    const view = options.win ?? (options.root.ownerDocument.defaultView as (Window & typeof globalThis) | null);
    if (!view) throw new Error('the ink rect reporter needs a window');
    this.win = view;
    this.frames = options.frames ?? { request: cb => view.requestAnimationFrame(() => cb()), cancel: h => view.cancelAnimationFrame(h as number) };
    const doc = options.root.ownerDocument;
    const listen = (target: EventTarget, type: string, capture = false): void => {
      const handler = (): void => this.invalidate();
      target.addEventListener(type, handler, { capture, passive: true });
      this.cleanups.push(() => target.removeEventListener(type, handler, { capture }));
    };
    // `scroll` does not bubble, so a capturing listener on the document sees the scroll of the page and of every scroller inside it.
    listen(doc, 'scroll', true);
    listen(view, 'resize');
    listen(view, 'orientationchange');
    const vv = view.visualViewport;
    if (vv) {
      listen(vv, 'resize');
      listen(vv, 'scroll');
    }
    const onHover = (event: Event): void => {
      if ((event as PointerEvent).pointerType !== 'pen') return;
      const block = (event.target as Element | null)?.closest?.(HOVER_TARGETS);
      const id = block?.getAttribute('data-block-id') ?? null;
      if (id !== null && id !== this.hovered) {
        this.hovered = id;
        this.invalidate();
      }
    };
    options.root.addEventListener('pointerover', onHover, { passive: true });
    this.cleanups.push(() => options.root.removeEventListener('pointerover', onHover));
    if (typeof view.ResizeObserver === 'function') {
      const ro = new view.ResizeObserver(() => this.invalidate());
      ro.observe(options.root);
      this.cleanups.push(() => ro.disconnect());
    }
    if (typeof view.MutationObserver === 'function') {
      const mo = new view.MutationObserver(() => this.invalidate());
      mo.observe(options.root, { subtree: true, childList: true, attributes: true, attributeFilter: ['style', 'data-height', 'data-block-id', 'data-paper', 'hidden'] });
      this.cleanups.push(() => mo.disconnect());
    }
  }

  /** The block ID the last report named (visible or not), or null before the first report. */
  currentBlockId(): string | null {
    return this.chosen ?? this.lastBlockId;
  }

  /** Something that can move or hide the rect changed (the tool state, the editor's editability, a stroke committed): recompute on the next frame. */
  invalidate(): void {
    if (this.destroyed || this.scheduled) return;
    this.scheduled = true;
    this.handle = this.frames.request(() => {
      this.scheduled = false;
      this.handle = null;
      this.run();
    });
  }

  /** Recompute and report now (a spec's seam; the page uses `invalidate`). */
  flushNow(): void {
    if (this.scheduled) {
      this.frames.cancel(this.handle);
      this.scheduled = false;
      this.handle = null;
    }
    this.run();
  }

  /** Forget what was reported (a note was closed or reopened): the next visible rect is always sent. */
  reset(): void {
    this.lastKey = null;
    this.lastBlockId = null;
    this.lastVisible = false;
    this.hovered = null;
    this.chosen = null;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.scheduled) this.frames.cancel(this.handle);
    for (const c of this.cleanups.splice(0)) c();
  }

  private metrics(): { width: number; height: number; offsetLeft: number; offsetTop: number; scale: number } {
    const vv = this.win.visualViewport;
    const dpr = this.win.devicePixelRatio > 0 ? this.win.devicePixelRatio : 1;
    const zoom = vv && vv.scale > 0 ? vv.scale : 1;
    return {
      width: vv?.width ?? this.win.innerWidth,
      height: vv?.height ?? this.win.innerHeight,
      offsetLeft: vv?.offsetLeft ?? 0,
      offsetTop: vv?.offsetTop ?? 0,
      scale: round(dpr * zoom, 3),
    };
  }

  private run(): void {
    if (this.destroyed) return;
    if (!this.options.isActive()) return this.hide();
    const m = this.metrics();
    interface Candidate {
      id: string;
      x: number;
      y: number;
      width: number;
      height: number;
      area: number;
    }
    const candidates: Candidate[] = [];
    for (const el of this.options.root.querySelectorAll<HTMLElement>(BLOCKS)) {
      const id = el.getAttribute('data-block-id');
      if (!id) continue;
      const r = el.getBoundingClientRect();
      const overlay = el.hasAttribute('data-image-ink');
      // A hidden overlay (the picture has not loaded) has no rect to write in.
      if (overlay && (el.hidden || r.width <= 0 || r.height <= 0)) continue;
      // An ink block is never transformed, so its layout size is its rect; an image overlay is scaled, so its rendered rect is the one native draws in.
      const x = (overlay ? r.left : r.left + el.clientLeft) - m.offsetLeft;
      const y = (overlay ? r.top : r.top + el.clientTop) - m.offsetTop;
      const width = overlay ? r.width : el.clientWidth > 0 ? el.clientWidth : r.width;
      const height = overlay ? r.height : el.clientHeight > 0 ? el.clientHeight : r.height;
      const overlapW = Math.min(x + width, m.width) - Math.max(x, 0);
      const overlapH = Math.min(y + height, m.height) - Math.max(y, 0);
      candidates.push({ id, x, y, width, height, area: overlapW > 0 && overlapH > 0 ? overlapW * overlapH : 0 });
    }
    const visible = candidates.filter(c => c.area > 0);
    const byId = (id: string | null | undefined): Candidate | undefined => (id ? visible.find(c => c.id === id) : undefined);
    const pick = byId(this.hovered) ?? byId(this.options.preferredBlockId?.()) ?? visible.reduce<Candidate | undefined>((best, c) => (best === undefined || c.area > best.area ? c : best), undefined);
    if (!pick) return this.hide();
    this.chosen = pick.id;
    const message: InkRectMessage = { type: 'ink-rect', blockId: pick.id, visible: true, x: round(pick.x), y: round(pick.y), width: round(pick.width), height: round(pick.height), scale: m.scale };
    const key = `${message.blockId}|${message.x}|${message.y}|${message.width}|${message.height}|${message.scale}`;
    this.lastBlockId = pick.id;
    this.lastVisible = true;
    if (key === this.lastKey) return;
    this.lastKey = key;
    this.options.report(message);
  }

  /** `visible: false` once (and nothing while it stays hidden); never before the first visible report, since native starts hidden. */
  private hide(): void {
    this.chosen = null;
    if (!this.lastVisible || this.lastBlockId === null) return;
    this.lastVisible = false;
    const m = this.metrics();
    this.lastKey = null;
    this.options.report({ type: 'ink-rect', blockId: this.lastBlockId, visible: false, x: 0, y: 0, width: 0, height: 0, scale: m.scale });
  }
}
