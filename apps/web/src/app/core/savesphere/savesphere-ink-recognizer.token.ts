import { inject, InjectionToken } from '@angular/core';
import type { InkRecognizer } from '@dude-devtools/savesphere';
import { PLATFORM_BRIDGE } from '../platform/platform-bridge.adapter';
import { WindowsInkRecognizer } from './windows-ink-recognizer';

/**
 * The handwriting recognition engine of this host, or null (Milestone 973, PD-224). Hub web in a browser and the PWA have no local engine (null): the Hub's `ink.recognize` job fills the
 * record instead. The Windows desktop app (the only host with `window.dude.sys`) provides a `WindowsInkRecognizer` backed by the `windows-sys` helper's `recognizeInk` method (Part B); it
 * answers `unavailable` until a registered English recognizer is confirmed. Only the lazy editor chunk injects this, so the main bundle gains nothing.
 */
export const SAVESPHERE_INK_RECOGNIZER = new InjectionToken<InkRecognizer | null>('DUDE-DevTools SaveSphere ink recognizer', {
  providedIn: 'root',
  factory: () => {
    const bridge = inject(PLATFORM_BRIDGE);
    const present = bridge.get();
    return present?.platform?.isDesktop && present.sys ? new WindowsInkRecognizer(() => bridge.get()?.sys) : null;
  },
});
