import { requireOptionalNativeModule } from 'expo-modules-core';
import type { CaptureLaunchPort } from './intake';

interface NativeCaptureModule {
  takeLaunchRequest(): string | null;
  refreshWidget(): void;
  addListener(name: 'onLaunchRequest', listener: () => void): { remove(): void };
}

const nativeModule = () => requireOptionalNativeModule<NativeCaptureModule>('DudeDevToolsSaveSphereCapture');

/**
 * Asks the home-screen widget to recount the queue (it shows a number and nothing else). Called when the app leaves or returns to the foreground, because the capture screen changes the queue
 * (a save, a discard) from JavaScript where the Kotlin side cannot see it. Best effort and silent: a host without the module has no widget.
 */
export function refreshCaptureWidget(): void {
  try { nativeModule()?.refreshWidget(); } catch { /* the widget refreshes at the next queue change */ }
}

/**
 * The `dude-devtools-savesphere-capture` module (Android): the pending launch link of the trampoline. The share intake itself never crosses the bridge (it writes the file queue in its own
 * activity). Optional, so a host without the module (a test run, another platform) simply has no launch requests. Nothing here is ever logged.
 */
export function nativeCaptureLaunch(): CaptureLaunchPort {
  const native = nativeModule();
  return {
    take: () => {
      try { return native?.takeLaunchRequest() ?? null; } catch { return null; }
    },
    subscribe: (listener) => {
      try {
        const subscription = native?.addListener('onLaunchRequest', listener);
        return () => subscription?.remove();
      } catch {
        return () => undefined;
      }
    },
  };
}
