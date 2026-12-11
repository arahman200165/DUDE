/** Timers, frames and clocks behind one seam, so the controller is deterministic under test and never reaches for host globals directly. */

export interface InkScheduler {
  /** A monotonic clock in milliseconds (`performance.now`), the one `PenTracker` and the frame loop compare against. */
  now(): number;
  /** Wall-clock milliseconds, the stroke's absolute `startTime`. */
  epochMs(): number;
  requestFrame(callback: () => void): number;
  cancelFrame(handle: number): void;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** The scheduler of a window (`requestAnimationFrame` falls back to a 16 ms timer where there is none). */
export function windowScheduler(view: Window & typeof globalThis): InkScheduler {
  const hasRaf = typeof view.requestAnimationFrame === 'function';
  return {
    now: () => (view.performance ? view.performance.now() : Date.now()),
    epochMs: () => Date.now(),
    requestFrame: callback => (hasRaf ? view.requestAnimationFrame(() => callback()) : (view.setTimeout(callback, 16) as unknown as number)),
    cancelFrame: handle => (hasRaf ? view.cancelAnimationFrame(handle) : view.clearTimeout(handle)),
    setTimeout: (callback, ms) => view.setTimeout(callback, ms),
    clearTimeout: handle => view.clearTimeout(handle as number),
  };
}

/** How long the frame loop outlives the pen: the first frame after idle is followed by a ~40 ms gap, so the loop stays warm for a second (PD-221). */
export const FRAME_LOOP_LINGER_MS = 1000;

/**
 * The `requestAnimationFrame` loop of PD-221. It runs while the pen hovers or draws (`setActive(true)`) and for `FRAME_LOOP_LINGER_MS` after
 * the pen leaves, and does dry-layer work only (`onFrame`): the wet stroke is drawn in the pointer handler, never here. `request()` asks for a single frame.
 */
export class FrameLoop {
  private handle: number | null = null;
  private active = false;
  private lingerUntil = 0;
  private wanted = false;

  constructor(
    private readonly scheduler: InkScheduler,
    private readonly onFrame: () => void,
  ) {}

  get running(): boolean {
    return this.handle !== null;
  }

  setActive(active: boolean): void {
    if (this.active === active) return;
    this.active = active;
    if (active) this.ensure();
    else this.lingerUntil = this.scheduler.now() + FRAME_LOOP_LINGER_MS;
  }

  /** Run `onFrame` at the next frame (and keep the loop going if it is already running). */
  request(): void {
    this.wanted = true;
    this.ensure();
  }

  stop(): void {
    if (this.handle !== null) this.scheduler.cancelFrame(this.handle);
    this.handle = null;
    this.active = false;
    this.wanted = false;
  }

  private ensure(): void {
    if (this.handle === null) this.handle = this.scheduler.requestFrame(() => this.tick());
  }

  private tick(): void {
    this.handle = null;
    this.wanted = false;
    this.onFrame();
    if (this.active || this.wanted || this.scheduler.now() < this.lingerUntil) this.ensure();
  }
}
