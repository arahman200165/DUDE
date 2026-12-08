import { useEffect } from 'react';
import { AppState } from 'react-native';
import { useRootNavigationState, useRouter } from 'expo-router';
import { nativeCaptureLaunch, refreshCaptureWidget } from './capture-native';
import { scheduleCaptureUploadForWaiting } from './capture-runtime';
import { createCaptureIntake } from './intake';
import { getCaptureQueueStore } from './queue';

/**
 * Mounted ONCE in `WorkbenchNavigator` (`app/_layout.tsx`), so only after private storage opened and the router exists. On mount and on every return to the foreground it pulls the
 * pending SaveSphere launch link from the trampoline (`takeLaunchRequest()`, which survives an OS kill that keeps the task, where a direct `PendingIntent` loses the new link) and opens
 * the capture route, then sweeps dead `.partial` copies and reconciles the queue (see `intake.ts`); when captures wait it asks the Kotlin upload job to look (it uploads nothing itself) and shows nothing. The home-screen widget recounts the queue on every return to the foreground (through `onReconciled`) and when the app leaves it, so a save or a discard made in the app is on the widget by the time the owner is home.
 */
export function useCaptureIntake(): void {
  const router = useRouter();
  const navigationReady = !!useRootNavigationState()?.key;
  useEffect(() => {
    if (!navigationReady) return;
    const intake = createCaptureIntake({ launch: nativeCaptureLaunch(), store: getCaptureQueueStore(), now: Date.now, navigate: (path) => router.navigate(path as never),
      // PD-186, app-open reconciliation: captures that wait (a share that landed with the app closed, a run that was stopped) get the upload job looking at them again.
      onReconciled: (queue) => { refreshCaptureWidget(); if (queue.summary.locallySaved + queue.summary.pendingUpload > 0) void scheduleCaptureUploadForWaiting(); } });
    const stop = intake.start();
    const foreground = AppState.addEventListener('change', (state) => { if (state === 'active') void intake.run(); else refreshCaptureWidget(); });
    return () => { stop(); foreground.remove(); };
  }, [navigationReady, router]);
}
