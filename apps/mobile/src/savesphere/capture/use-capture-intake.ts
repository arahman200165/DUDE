import { useEffect } from 'react';
import { AppState } from 'react-native';
import { useRootNavigationState, useRouter } from 'expo-router';
import { nativeCaptureLaunch } from './capture-native';
import { createCaptureIntake } from './intake';
import { getCaptureQueueStore } from './queue';

/**
 * Mounted ONCE in `WorkbenchNavigator` (`app/_layout.tsx`), so only after private storage opened and the router exists. On mount and on every return to the foreground it pulls the
 * pending SaveSphere launch link from the trampoline (`takeLaunchRequest()`, which survives an OS kill that keeps the task, where a direct `PendingIntent` loses the new link) and opens
 * the capture route, then sweeps dead `.partial` copies and reconciles the queue (see `intake.ts`). It starts no upload and shows nothing itself.
 */
export function useCaptureIntake(): void {
  const router = useRouter();
  const navigationReady = !!useRootNavigationState()?.key;
  useEffect(() => {
    if (!navigationReady) return;
    const intake = createCaptureIntake({ launch: nativeCaptureLaunch(), store: getCaptureQueueStore(), now: Date.now, navigate: (path) => router.navigate(path as never) });
    const stop = intake.start();
    const foreground = AppState.addEventListener('change', (state) => { if (state === 'active') void intake.run(); });
    return () => { stop(); foreground.remove(); };
  }, [navigationReady, router]);
}
