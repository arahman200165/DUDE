import { EnvironmentInjector, inject, provideAppInitializer, type EnvironmentProviders } from '@angular/core';
import { PLATFORM_BRIDGE } from '../../platform/platform-bridge.adapter';

/** The longest the browser may wait before the mirror driver loads on its own, so the first paint and the first route are never delayed by it. */
const IDLE_TIMEOUT_MS = 3000;

export type MirrorIdleScheduler = (callback: () => void, timeout: number) => void;

const browserIdle: MirrorIdleScheduler = (callback, timeout) => {
  const idle = (globalThis as { requestIdleCallback?: (cb: () => void, options?: { timeout: number }) => number }).requestIdleCallback;
  if (typeof idle === 'function') idle(callback, { timeout });
  else setTimeout(callback, 0);
};

/**
 * The only eager part of the Markdown mirror's driver (32-SS3, Milestone 919 part B; PD-195): an app initializer that does nothing unless the desktop bridge has `savesphereMirror` (so Pages, standalone
 * web, Hub web and older desktops load nothing), and otherwise schedules, for when the browser is idle after bootstrap, a dynamic import of `SaveSphereMirrorDriverService` (which pulls the driver, the
 * payload builder and, on first use, Yjs). Never import the service, the driver or the builder from an eager file; this file is the seam (`savesphere-capture-queue.lazy.ts` is the precedent).
 */
export function provideSaveSphereMirrorDriver(schedule: MirrorIdleScheduler = browserIdle): EnvironmentProviders {
  return provideAppInitializer(() => {
    if (inject(PLATFORM_BRIDGE).get()?.savesphereMirror === undefined) return;
    const injector = inject(EnvironmentInjector);
    schedule(() => {
      void import('./mirror-driver.service').then(({ SaveSphereMirrorDriverService }) => injector.get(SaveSphereMirrorDriverService).start()).catch(() => undefined);
    }, IDLE_TIMEOUT_MS);
  });
}
