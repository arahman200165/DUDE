import { EnvironmentInjector, inject, provideAppInitializer, type EnvironmentProviders } from '@angular/core';
import { PLATFORM_BRIDGE } from '../../platform/platform-bridge.adapter';

/** The longest the browser may wait before the editor-session service loads on its own, so the first paint and the first route are never delayed by it. */
const IDLE_TIMEOUT_MS = 3000;

export type EditorIdleScheduler = (callback: () => void, timeout: number) => void;

const browserIdle: EditorIdleScheduler = (callback, timeout) => {
  const idle = (globalThis as { requestIdleCallback?: (cb: () => void, options?: { timeout: number }) => number }).requestIdleCallback;
  if (typeof idle === 'function') idle(callback, { timeout });
  else setTimeout(callback, 0);
};

/**
 * The only eager part of the external-editor round-trip (32-SS3, Milestone 921, PD-196): an app initializer that does nothing unless the desktop bridge has `savesphereEditor` (so Pages, standalone web,
 * Hub web and older desktops load nothing) and otherwise schedules, for when the browser is idle, a dynamic import of `ExternalEditorService` (which pulls the mirror's handler and, on first use, Yjs). It
 * is what brings a save back after the window was reloaded while a note was still open in another app. Never import the service from an eager file (`mirror-driver.lazy.ts` is the precedent).
 */
export function provideSaveSphereEditorSessions(schedule: EditorIdleScheduler = browserIdle): EnvironmentProviders {
  return provideAppInitializer(() => {
    if (inject(PLATFORM_BRIDGE).get()?.savesphereEditor === undefined) return;
    const injector = inject(EnvironmentInjector);
    schedule(() => {
      void import('./editor-session.service').then(({ ExternalEditorService }) => injector.get(ExternalEditorService).start()).catch(() => undefined);
    }, IDLE_TIMEOUT_MS);
  });
}
