/**
 * Thumbnails for the outline panel (32-SS4, Milestone 977, PD-225). `ThumbnailQueue` runs one render at a time, and only while the viewer says it is idle (page renders win), so a long strip never
 * competes with the page the reader is on. `ThumbnailStrip` is a small framework-free list, virtualized from `scrollTop` with the same prefix sums as the pages, whose items draw through
 * `PdfViewer.renderThumbnail`, mark the current page and jump to a page on click.
 */
import { PageLayoutIndex } from './virtualization.js';

export interface TaskSignal {
  readonly cancelled: boolean;
  onCancel(fn: () => void): void;
}

interface Task {
  run: (signal: TaskSignal) => Promise<void>;
  cancelled: boolean;
  cancelFns: (() => void)[];
  signal: TaskSignal;
}

export class ThumbnailQueue {
  private readonly pending: Task[] = [];
  private running = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  /** `isIdle` says whether the page renders are done; the queue waits while it is false. */
  constructor(private readonly isIdle: () => boolean) {}

  /** Queues a render; returns a function that cancels it (before or during its run). */
  enqueue(run: (signal: TaskSignal) => Promise<void>): () => void {
    const task: Task = {
      run,
      cancelled: false,
      cancelFns: [],
      signal: {
        get cancelled() { return task.cancelled; },
        onCancel: (fn) => { if (task.cancelled) fn(); else task.cancelFns.push(fn); },
      },
    };
    this.pending.push(task);
    this.pump();
    return () => {
      task.cancelled = true;
      for (const fn of task.cancelFns.splice(0)) fn();
      const at = this.pending.indexOf(task);
      if (at >= 0) this.pending.splice(at, 1);
    };
  }

  /** Cancels everything queued (a run in progress is cancelled through its signal). */
  cancelAll(): void {
    for (const task of this.pending.splice(0)) task.cancelled = true;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  dispose(): void {
    this.disposed = true;
    this.cancelAll();
  }

  private pump(): void {
    if (this.running || this.timer !== undefined || this.disposed || this.pending.length === 0) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.step();
    }, this.isIdle() ? 0 : 60);
  }

  private async step(): Promise<void> {
    if (this.running || this.disposed) return;
    if (!this.isIdle()) {
      this.pump();
      return;
    }
    const task = this.pending.shift();
    if (task === undefined) return;
    this.running = true;
    try {
      if (!task.cancelled) await task.run(task.signal);
    } catch {
      // a thumbnail that cannot be drawn stays blank
    } finally {
      task.cancelFns.length = 0;
      this.running = false;
      this.pump();
    }
  }
}

/** What the strip needs of a viewer. */
export interface ThumbnailSource {
  readonly numPages: number;
  readonly currentPage: number;
  getPageSize(pageIndex: number): { width: number; height: number } | null;
  renderThumbnail(pageIndex: number, canvas: HTMLCanvasElement, cssWidth: number): () => void;
  scrollToPage(pageIndex: number): void;
  on(event: 'pagechange' | 'rotationchange' | 'documentloaded', listener: () => void): () => void;
}

export interface ThumbnailStripOptions {
  container: HTMLElement;
  viewer: ThumbnailSource;
  /** Thumbnail width in CSS pixels (default 96). */
  width?: number;
  /** Builds the accessible name of one item (default "Page N"). */
  label?: (pageIndex: number) => string;
}

const LABEL_HEIGHT = 18;
const ITEM_PADDING = 8;

/** A virtualized list of page thumbnails. `destroy()` cancels every pending thumbnail and removes the list. */
export class ThumbnailStrip {
  private readonly doc: Document;
  private readonly scroller: HTMLElement;
  private readonly inner: HTMLElement;
  private readonly items = new Map<number, { el: HTMLElement; cancel: () => void }>();
  private layout: PageLayoutIndex | null = null;
  private readonly width: number;
  private readonly offs: (() => void)[] = [];
  private raf = 0;
  private destroyed = false;

  constructor(private readonly options: ThumbnailStripOptions) {
    this.doc = options.container.ownerDocument;
    this.width = options.width ?? 96;
    this.scroller = this.doc.createElement('div');
    this.scroller.className = 'pdfv-thumbs';
    this.scroller.tabIndex = 0;
    this.scroller.setAttribute('role', 'list');
    this.scroller.setAttribute('aria-label', 'Page thumbnails');
    this.inner = this.doc.createElement('div');
    this.inner.className = 'pdfv-thumbs-inner';
    this.scroller.appendChild(this.inner);
    options.container.appendChild(this.scroller);
    this.scroller.addEventListener('scroll', this.onScroll, { passive: true });
    this.offs.push(
      options.viewer.on('documentloaded', () => this.rebuild()),
      options.viewer.on('rotationchange', () => this.rebuild()),
      options.viewer.on('pagechange', () => this.markCurrent()),
    );
    this.rebuild();
  }

  private itemHeight(): number {
    const size = this.options.viewer.getPageSize(0);
    const aspect = size === null ? 1.3 : size.height / Math.max(1, size.width);
    return Math.round(this.width * aspect) + LABEL_HEIGHT + ITEM_PADDING;
  }

  /** Lays the list out again (the page count or the rotation changed). */
  rebuild(): void {
    if (this.destroyed) return;
    for (const index of [...this.items.keys()]) this.drop(index);
    const count = this.options.viewer.numPages;
    this.layout = count === 0 ? null : new PageLayoutIndex(count, this.itemHeight(), 4, 4);
    this.inner.style.height = `${this.layout?.totalHeight ?? 0}px`;
    this.update();
  }

  private readonly onScroll = (): void => {
    if (this.raf !== 0) return;
    this.raf = (this.doc.defaultView as Window).requestAnimationFrame(() => {
      this.raf = 0;
      this.update();
    });
  };

  private update(): void {
    const layout = this.layout;
    if (layout === null || this.destroyed) return;
    const range = layout.visibleRange(this.scroller.scrollTop, this.scroller.clientHeight || 400, layout.heightOf(0));
    if (range === null) return;
    for (const index of [...this.items.keys()]) if (index < range.first || index > range.last) this.drop(index);
    for (let i = range.first; i <= range.last; i++) if (!this.items.has(i)) this.add(i);
    this.markCurrent();
  }

  private add(index: number): void {
    const layout = this.layout;
    if (layout === null) return;
    const button = this.doc.createElement('button');
    button.type = 'button';
    button.className = 'pdfv-thumb';
    button.setAttribute('role', 'listitem');
    button.setAttribute('aria-label', this.options.label?.(index) ?? `Page ${index + 1}`);
    button.style.top = `${layout.offsetOf(index)}px`;
    button.style.height = `${layout.heightOf(index)}px`;
    const frame = this.doc.createElement('span');
    frame.className = 'pdfv-thumb-frame';
    const size = this.options.viewer.getPageSize(index) ?? { width: this.width, height: this.width * 1.3 };
    frame.style.width = `${this.width}px`;
    frame.style.height = `${Math.round((this.width * size.height) / Math.max(1, size.width))}px`;
    const canvas = this.doc.createElement('canvas');
    frame.appendChild(canvas);
    const label = this.doc.createElement('span');
    label.className = 'pdfv-thumb-label';
    label.textContent = String(index + 1);
    button.append(frame, label);
    button.addEventListener('click', () => this.options.viewer.scrollToPage(index));
    this.inner.appendChild(button);
    this.items.set(index, { el: button, cancel: this.options.viewer.renderThumbnail(index, canvas, this.width) });
  }

  private drop(index: number): void {
    const item = this.items.get(index);
    if (item === undefined) return;
    item.cancel();
    item.el.remove();
    this.items.delete(index);
  }

  private markCurrent(): void {
    const current = this.options.viewer.currentPage;
    for (const [index, item] of this.items) {
      if (index === current) item.el.setAttribute('aria-current', 'page');
      else item.el.removeAttribute('aria-current');
    }
  }

  /** Scrolls the list so the current page's thumbnail is in view (for when the panel opens). */
  revealCurrent(): void {
    const layout = this.layout;
    if (layout === null) return;
    const top = layout.offsetOf(this.options.viewer.currentPage);
    this.scroller.scrollTop = Math.max(0, top - (this.scroller.clientHeight - layout.heightOf(0)) / 2);
    this.update();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const index of [...this.items.keys()]) this.drop(index);
    for (const off of this.offs) off();
    this.scroller.removeEventListener('scroll', this.onScroll);
    this.scroller.remove();
  }
}
