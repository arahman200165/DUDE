import { AppState } from 'react-native';
import { MobileHubError } from '../../hub/types';
import { fileRangeSha256, fileRangeSource } from '../../hub/native';
import type { SaveSphereRuntime } from '../runtime';
import { captureAvailability } from './screen-model';
import { createForegroundDrain, type ForegroundDrain } from './foreground-drain';
import { getCaptureQueueStore } from './queue';
import { CaptureQueueRunner, createDeviceCapturePort, type CaptureBlockReason, type CaptureDeviceCaller, type DrainOptions, type DrainResult } from './runner';

/**
 * The production wiring of the capture screen's foreground upload (32-SS3, Milestone 902 part C): one `CaptureQueueRunner` per SaveSphere runtime over the shared file queue, reaching the
 * Hub through whichever device session the runtime has attached (so a re-pairing needs no new runner), behind the single [startForegroundDrain] seam. The screen calls only that seam and
 * [abortForegroundDrain]; it never builds a runner. Nothing here stores a credential or logs content.
 */

interface Entry { readonly drain: ForegroundDrain; gate: CaptureBlockReason | null }
const entries = new WeakMap<SaveSphereRuntime, Entry>();
const listeners = new Set<() => void>();

/** Milestone 903 replaces this with a check that the WorkManager job is NOT the one uploader (it is scheduled and healthy). Until then the foreground drain is the uploader. */
let foregroundAllowed: () => boolean = () => true;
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

/** Starts the foreground upload ("Upload now", after a save, on opening the screen). Null when the foreground path is not allowed or no runtime exists. */
export async function startForegroundDrain(runtime: SaveSphereRuntime | null, options?: DrainOptions): Promise<DrainResult | null> {
  if (runtime === null) return null;
  const entry = entryFor(runtime);
  started.add(runtime);
  ensureBackgroundAbort();
  try {
    entry.gate = captureAvailability(await runtime.snapshot()).reason;
  } catch {
    entry.gate = 'hub-unavailable';
  }
  return entry.drain.start(options);
}

/** Stops the upload in flight now (the screen does not need this: the app leaving the foreground already does). */
export function abortForegroundDrain(runtime: SaveSphereRuntime | null): void {
  if (runtime !== null) entries.get(runtime)?.drain.abort();
}
