import { initialPenActivity, isPenActive, isPenDown, reducePenActivity, type PenEventKind } from './classify.js';
import type { PenActivity } from './types.js';
import type { InkScheduler } from './scheduler.js';

/**
 * Document-wide pen presence for palm rejection. A palm can land on an ink block while the pen hovers somewhere else in the page, so
 * this listens on the whole document (capture phase, passive) instead of on one container, and is shared by every ink block through
 * the `InkToolState`. The first pen event also says a pen exists (`onPenSeen`), which makes ink containers drawing-capable.
 */
export class PenTracker {
  private state: PenActivity = initialPenActivity();
  private readonly downListeners = new Set<(pointerId: number) => void>();
  private attachments = 0;
  private detachDocument: (() => void) | null = null;

  constructor(
    private readonly scheduler: Pick<InkScheduler, 'now'>,
    private readonly onPenSeen?: () => void,
  ) {}

  observe(event: PenEventKind, pointerId: number): void {
    this.state = reducePenActivity(this.state, event, pointerId, this.scheduler.now());
    if (event === 'down') for (const listener of [...this.downListeners]) listener(pointerId);
    if (event !== 'leave' && event !== 'cancel') this.onPenSeen?.();
  }

  /** A pen is down or hovering. */
  isActive(): boolean {
    return isPenActive(this.state, this.scheduler.now());
  }

  isDown(): boolean {
    return isPenDown(this.state);
  }

  /** Called when a pen touches the screen anywhere, so a touch stroke that began first can be dropped as a palm. */
  onPenDown(listener: (pointerId: number) => void): () => void {
    this.downListeners.add(listener);
    return () => this.downListeners.delete(listener);
  }

  /** Start listening on a document (reference counted: each `attach` needs its returned `detach`). */
  attach(doc: Document): () => void {
    if (this.attachments++ === 0) this.detachDocument = this.listen(doc);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      if (--this.attachments === 0) {
        this.detachDocument?.();
        this.detachDocument = null;
      }
    };
  }

  private listen(doc: Document): () => void {
    const kinds: Record<string, PenEventKind> = { pointerdown: 'down', pointerup: 'up', pointercancel: 'cancel', pointermove: 'hover', pointerover: 'hover', pointerenter: 'hover', pointerout: 'leave' };
    const handler = (event: Event): void => {
      const e = event as PointerEvent;
      if (e.pointerType !== 'pen') return;
      const kind = kinds[e.type];
      if (!kind) return;
      // `pointerout` also fires between elements; only leaving the document (no related target) is the pen going away.
      if (kind === 'leave' && e.relatedTarget) return;
      this.observe(kind, e.pointerId);
    };
    const options = { capture: true, passive: true } as const;
    for (const type of Object.keys(kinds)) doc.addEventListener(type, handler, options);
    return () => {
      for (const type of Object.keys(kinds)) doc.removeEventListener(type, handler, options);
    };
  }
}
