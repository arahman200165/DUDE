import { EnvironmentInjector, computed, inject, provideAppInitializer, signal, type EnvironmentProviders, type Provider, type Signal } from '@angular/core';
import type { CaptureDraft, CaptureSubmitOptions, CaptureSubmitResult, CaptureSubmitter } from './savesphere-capture';
import { CAPTURE_QUEUE_CONTROL, CAPTURE_QUEUE_VIEW, type CaptureQueueControl, type CaptureQueueEntry, type CaptureQueueView, type QueuedCaptureContent } from './savesphere-capture-queue';
import type { SaveSphereCaptureQueueService } from './savesphere-capture-queue.service';
import { CAPTURE_SUBMITTER } from './savesphere-capture-submitter.token';
import { SaveSphereError } from './savesphere.port';

/** Shown when the queue code could not be fetched (a first load that is also offline): nothing was kept, so the sender is told plainly. */
export const CAPTURE_QUEUE_UNAVAILABLE_MESSAGE = 'Capture could not start because part of the app did not load, so nothing was saved. Reload the page and try again.';

const NO_ENTRIES: readonly CaptureQueueEntry[] = [];
/** The wait before the queue loads on its own, so the first paint and the first route are never delayed by it. */
const IDLE_TIMEOUT_MS = 3000;

/**
 * The Hub web build's capture queue as the rest of the app sees it (32-SS3, Milestone 900; bundle fix at Milestone 904): the `CAPTURE_SUBMITTER`, the `CAPTURE_QUEUE_VIEW` and the
 * `CAPTURE_QUEUE_CONTROL`. The real service (`SaveSphereCaptureQueueService`, with the encrypted store and the runner) is about 25 kB of the initial bundle, and almost nothing needs it before the first
 * paint, so it is a lazy chunk: this facade is a few signals that mirror it, and `load()` imports it once. The queue loads (and starts draining: start-up, `online`, tab visible) when the browser is idle after
 * bootstrap (`provideSaveSphereCaptureQueue`), and at once on the first thing that needs it (a submit, a sign-out check, Retry or Discard), which wait for it. Until it has loaded the queue looks empty
 * and signed in, so every call that must see the real queue (`refresh`, `readAll`, `wipe`, `resumeAfterOwnerChange`, `submit`) awaits the load first and a sign-out never decides on an unloaded queue.
 *
 * It is deliberately a plain class (no `@Injectable`) built by a provider factory: a decorated class carries static initializers the bundler cannot drop, which would keep this file, and the
 * submitter it imports, in the default build's initial bundle even though only the Hub build constructs it.
 */
export class LazyCaptureQueue implements CaptureSubmitter, CaptureQueueView, CaptureQueueControl {
  private readonly injector = inject(EnvironmentInjector);
  private readonly service = signal<SaveSphereCaptureQueueService | null>(null);
  private loading: Promise<SaveSphereCaptureQueueService> | null = null;

  readonly entries: Signal<readonly CaptureQueueEntry[]> = computed(() => this.service()?.entries() ?? NO_ENTRIES);
  readonly count: Signal<number> = computed(() => this.service()?.count() ?? 0);
  readonly ownerBinding: Signal<string | null> = computed(() => this.service()?.ownerBinding() ?? null);
  readonly needsSignIn: Signal<boolean> = computed(() => this.service()?.needsSignIn() ?? false);
  readonly ownerConflict: Signal<boolean> = computed(() => this.service()?.ownerConflict() ?? false);

  /** Imports the queue service (once), starts it and resolves it. A failed import is forgotten so the next call tries again. */
  load(): Promise<SaveSphereCaptureQueueService> {
    this.loading ??= import('./savesphere-capture-queue.service').then(({ SaveSphereCaptureQueueService: queue }) => {
      const instance = this.injector.get(queue);
      this.service.set(instance);
      instance.start();
      return instance;
    });
    const pending = this.loading;
    pending.catch(() => {
      if (this.loading === pending) this.loading = null;
    });
    return pending;
  }

  async submit(draft: CaptureDraft, files: readonly File[], options?: CaptureSubmitOptions): Promise<CaptureSubmitResult> {
    let queue: SaveSphereCaptureQueueService;
    try {
      queue = await this.load();
    } catch {
      throw new SaveSphereError('unreachable', CAPTURE_QUEUE_UNAVAILABLE_MESSAGE);
    }
    return queue.submit(draft, files, options);
  }

  retry(key: string): void {
    void this.load().then((queue) => queue.retry(key), () => undefined);
  }

  discard(key: string): void {
    void this.load().then((queue) => queue.discard(key), () => undefined);
  }

  async refresh(): Promise<void> {
    await (await this.load()).refresh();
  }

  async readAll(): Promise<readonly QueuedCaptureContent[]> {
    return (await this.load()).readAll();
  }

  async wipe(): Promise<void> {
    // Never throws: with no queue code there is nothing in memory to wipe, and the origin wipe deletes the database itself.
    await this.load().then((queue) => queue.wipe(), () => undefined);
  }

  async resumeAfterOwnerChange(): Promise<void> {
    await (await this.load()).resumeAfterOwnerChange();
  }
}

type IdleScheduler = (callback: () => void, timeout: number) => void;

const browserIdle: IdleScheduler = (callback, timeout) => {
  const idle = (globalThis as { requestIdleCallback?: (cb: () => void, options?: { timeout: number }) => number }).requestIdleCallback;
  if (typeof idle === 'function') idle(callback, { timeout });
  else setTimeout(callback, 0);
};

/**
 * The providers of the Hub web build (called from `app.config.ts` only when `BUILD_HOST === 'hub'`; a function, not a constant, so the default build drops this file and the queue chunk with it): the
 * facade is the `CAPTURE_SUBMITTER`, the `CAPTURE_QUEUE_VIEW` and the `CAPTURE_QUEUE_CONTROL`, and it loads and starts the real queue when the browser is idle after bootstrap, so captures queued in an
 * earlier session (or kept by the share-target worker) upload without the owner opening SaveSphere first. Every other build keeps the direct submitter, the empty view and no control.
 */
export function provideSaveSphereCaptureQueue(schedule: IdleScheduler = browserIdle): ReadonlyArray<Provider | EnvironmentProviders> {
  return [
    { provide: LazyCaptureQueue, useFactory: () => new LazyCaptureQueue() },
    { provide: CAPTURE_SUBMITTER, useExisting: LazyCaptureQueue },
    { provide: CAPTURE_QUEUE_VIEW, useExisting: LazyCaptureQueue },
    { provide: CAPTURE_QUEUE_CONTROL, useExisting: LazyCaptureQueue },
    provideAppInitializer(() => {
      const queue = inject(LazyCaptureQueue);
      schedule(() => void queue.load().catch(() => undefined), IDLE_TIMEOUT_MS);
    }),
  ];
}
