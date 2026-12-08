import { requireOptionalNativeModule } from 'expo-modules-core';
import type { CaptureLaunchPort } from './intake';

interface NativeCaptureModule {
  takeLaunchRequest(): string | null;
  addListener(name: 'onLaunchRequest', listener: () => void): { remove(): void };
}

/**
 * The `dude-savesphere-capture` module (Android): the pending launch link of the trampoline. The share intake itself never crosses the bridge (it writes the file queue in its own
 * activity). Optional, so a host without the module (a test run, another platform) simply has no launch requests. Nothing here is ever logged.
 */
export function nativeCaptureLaunch(): CaptureLaunchPort {
  const native = requireOptionalNativeModule<NativeCaptureModule>('DudeSaveSphereCapture');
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
