import { AppState } from 'react-native';
import { MobileHubError } from '../../hub/types';
import { beginCaptureForegroundUpload, cancelCaptureUpload, captureUploadStatus, endCaptureForegroundUpload, fileRangeSha256, fileRangeSource, scheduleCaptureUpload } from '../../hub/native';
import type { SaveSphereRuntime } from '../runtime';
import { captureAvailability } from './screen-model';
import { createForegroundDrain, type ForegroundDrain } from './foreground-drain';
import { getCaptureQueueStore } from './queue';
import { createCaptureUploadJob, createUploadRequester, drainResultOfLastRun, type CaptureUploadJob } from './upload-job';
import { CaptureQueueRunner, createDeviceCapturePort, type CaptureBlockReason, type CaptureDeviceCaller, type DrainOptions, type DrainResult } from './runner';

/**
 * The production wiring of the capture screen's foreground upload (32-SS3, Milestone 902 part C): one `CaptureQueueRunner` per SaveSphere runtime over the shared file queue, reaching the
 * Hub through whichever device session the runtime has attached (so a re-pairing needs no new runner), behind the single [startForegroundDrain] seam. The screen calls only that seam and
 * [abortForegroundDrain]; it never builds a runner. Nothing here stores a credential or logs content.
 */

interface Entry { readonly drain: ForegroundDrain; gate: CaptureBlockReason | null }
const entries = new WeakMap<SaveSphereRuntime, Entry>();
const listeners = new Set<() => void>();

/**
 * The Kotlin WorkManager job (Milestone 903, PD-186) is the ONE uploader of the queue; the foreground drain runs only when it is not uploading. `captureUploadJob()` is the app's handle on it
 * (a host without the native module has no job and the foreground drain is the uploader, as before).
 */
const uploadJob = createCaptureUploadJob({
  schedule: scheduleCaptureUpload, cancel: cancelCaptureUpload, status: captureUploadStatus, beginForeground: beginCaptureForegroundUpload, endForeground: endCaptureForegroundUpload,
});
export const captureUploadJob = (): CaptureUploadJob => uploadJob;

/** The gate of the foreground drain: false while the worker is the uploader (`captureUploadStatus().running`, kept fresh by every request). */
let foregroundAllowed: () => boolean = () => !uploadJob.isWorkerRunning();
export function setForegroundDrainAllowed(allowed: () => boolean): void { foregroundAllowed = allowed; }

/** The queue changed (a drain moved a capture, or the screen saved, retried or discarded one): a view reads the queue again. */
export function subscribeCaptureQueue(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function notifyCaptureQueueChanged(): void {
  for (const listener of listeners) { try { listener(); } catch { /* a listener never breaks the queue */ } }
}

function entryFor(runtime: SaveSphereRuntime): Entry {
  const existing = entries.get(runtime);
  if (existing !== undefined) return existing;
  const caller: CaptureDeviceCaller = {
    withToken: (fn, options) => {
      const hub = runtime.captureHub();
      if (hub === null) return Promise.reject(new MobileHubError('not-enrolled', 'This device is not connected to a Hub.'));
      return hub.caller.withToken(fn, options);
    },
  };
  const state: Entry = {
    gate: null,
    drain: createForegroundDrain({
      runner: new CaptureQueueRunner({
        store: getCaptureQueueStore(), port: createDeviceCapturePort(caller, { source: fileRangeSource, sha256Hex: fileRangeSha256 }), deviceId: () => runtime.captureHub()?.deviceId ?? null,
        now: Date.now, random: Math.random, gate: () => state.gate, onChange: notifyCaptureQueueChanged,
      }),
      allowed: () => foregroundAllowed(),
    }),
  };
  entries.set(runtime, state);
  return state;
}

/** PD-186: the foreground path uploads only while the app is in the foreground. One listener (installed with the first drain) stops every drain when the app leaves it, wherever the owner navigated. */
const started = new Set<SaveSphereRuntime>();
let backgroundAbort: { remove(): void } | null = null;
function ensureBackgroundAbort(): void {
  backgroundAbort ??= AppState.addEventListener('change', (state) => {
    if (state !== 'active') for (const runtime of started) entries.get(runtime)?.drain.abort();
  });
}

/** What this phone already knows blocks any upload (not connected, SaveSphere off), or `hub-unavailable` when the runtime cannot say. */
async function availabilityGate(runtime: SaveSphereRuntime): Promise<CaptureBlockReason | null> {
  try { return captureAvailability(await runtime.snapshot()).reason; } catch { return 'hub-unavailable'; }
}

/**
 * Starts the foreground upload ("Upload now", Retry, and the fallback when there is no job). It takes the queue from the native lock first, so it never runs beside the worker (null when the
 * worker is uploading, the foreground path is not allowed, or no runtime exists), and gives it back when the pass ends.
 */
export async function startForegroundDrain(runtime: SaveSphereRuntime | null, options?: DrainOptions): Promise<DrainResult | null> {
  if (runtime === null) return null;
  const entry = entryFor(runtime);
  started.add(runtime);
  ensureBackgroundAbort();
  entry.gate = await availabilityGate(runtime);
  await uploadJob.refresh();
  if (!foregroundAllowed() || !(await uploadJob.beginForeground())) return null;
  try {
    return await entry.drain.start(options);
  } finally {
    await uploadJob.endForeground();
  }
}

/**
 * The one way the app asks for a capture upload (the capture screen's save, open and return to the foreground, and Upload now / Retry with `force`). The Kotlin job is the uploader; see
 * `createUploadRequester` for the rules. Answers what the last job run reported (a block reason) or the foreground pass.
 */
export function requestCaptureUpload(runtime: SaveSphereRuntime | null, options?: DrainOptions): Promise<DrainResult | null> {
  if (runtime === null) return Promise.resolve(null);
  return createUploadRequester({ job: uploadJob, gate: () => availabilityGate(runtime), foreground: (next) => startForegroundDrain(runtime, next) })(options);
}

/** What the job's last run reported (a block reason as a `DrainResult`), for a screen that watches the queue; null when it did not stop for one. */
export async function observeCaptureUpload(): Promise<DrainResult | null> {
  return drainResultOfLastRun((await uploadJob.refresh())?.lastRun ?? null);
}

/** The app opened or returned to the foreground with captures waiting (a share that landed while it was closed, a capture left by an earlier run): make sure the job looks at the queue. */
export async function scheduleCaptureUploadForWaiting(): Promise<boolean> {
  return uploadJob.schedule();
}

/** Stops the upload in flight now (the screen does not need this: the app leaving the foreground already does). */
export function abortForegroundDrain(runtime: SaveSphereRuntime | null): void {
  if (runtime !== null) entries.get(runtime)?.drain.abort();
}
