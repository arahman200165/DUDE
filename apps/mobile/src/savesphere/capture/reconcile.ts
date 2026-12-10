import { CAPTURE_QUEUE_BACKOFF_SCHEDULE_MS, type CaptureQueueFailure, type CaptureQueueState } from '@dude-devtools/savesphere/capture-queue';
import { SAVE_STATE_LABELS } from '@dude-devtools/savesphere/save-state';
import { utf8ByteLength } from '@dude-devtools/savesphere/text-bytes';
import { CAPTURE_TEXT_MAX_BYTES } from '@dude-devtools/savesphere/limits';
import type { CaptureQueueStore, CaptureScan, QueuedCapture, UnreadableCapture } from './store';

/**
 * The failed-capture state and the app-open reconciliation of the Android capture queue (32-SS3, Milestone 902, PD-164, PD-186). PURE except [reconcileCaptureQueue], which only applies the
 * plan through the store. The capture screen and the inbox's Waiting to upload section read [describeCapture] and [summarizeQueue]; nothing here shows content beyond a short preview and
 * never a path, a URL's secret parts or an error message from the network.
 */

/** Closed codes of why a capture is `failed` beyond the three `CaptureQueueFailure` classes. They are written to `failed.json` and shown through a fixed sentence. */
export const CAPTURE_FAILURE_CODES = ['staged-file-missing', 'text-too-large', 'refused', 'too-large', 'gave-up', 'unreadable'] as const;
export type CaptureFailureCode = (typeof CAPTURE_FAILURE_CODES)[number];

const FAILURE_MESSAGES: Record<CaptureFailureCode, string> = {
  'staged-file-missing': 'A file of this capture is no longer on this phone. Discard it and capture it again.',
  'text-too-large': 'The text is over 256 KiB, which the Hub does not accept. Discard it and capture a shorter text.',
  refused: 'The Hub refused this capture. Retry it, or discard it.',
  'too-large': 'This capture is too large for the Hub. Discard it, or send fewer or smaller files.',
  'gave-up': 'Uploading kept failing. Retry it when the Hub is reachable.',
  unreadable: 'This capture could not be read from the phone. Discard it.',
};
const isFailureCode = (value: unknown): value is CaptureFailureCode => typeof value === 'string' && (CAPTURE_FAILURE_CODES as readonly string[]).includes(value);

/** The fixed sentence for a failed capture (never an error message from the network). */
export function failureMessage(failure: CaptureQueueFailure | null, code?: string): string {
  if (isFailureCode(code) && code !== 'refused' && code !== 'too-large' && code !== 'gave-up') return FAILURE_MESSAGES[code];
  return FAILURE_MESSAGES[failure ?? 'refused'];
}

export type CaptureEntryState = CaptureQueueState | 'unreadable';

/** What one row of Waiting to upload shows. */
export interface CaptureEntryView {
  readonly key: string;
  readonly state: CaptureEntryState;
  /** The PD-164 label (`locally saved`, `pending upload`, `failed`). */
  readonly label: string;
  /** One short line: the title, the first line of the text, the URL or the first file name. */
  readonly preview: string;
  readonly createdAt: number;
  readonly fileCount: number;
  readonly totalBytes: number;
  /** Files whose upload finished, of `fileCount` (the screen shows "uploading, 1 of 3"). */
  readonly filesUploaded: number;
  readonly attempts: number;
  readonly nextAttemptAt: number | null;
  /** The fixed sentence while `failed`, else null. */
  readonly failureMessage: string | null;
  /** The owner may press Retry (a failed capture whose bytes are still here). */
  readonly canRetry: boolean;
  /** Discard is always available (the screen asks for the confirmation). */
  readonly canDiscard: true;
}

const PREVIEW_CHARS = 80;
const flat = (text: string): string => {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > PREVIEW_CHARS ? `${line.slice(0, PREVIEW_CHARS - 1)}…` : line;
};

export function describeCapture(capture: QueuedCapture): CaptureEntryView {
  const { envelope, status, failed } = capture;
  const preview = flat(envelope.title ?? envelope.text ?? envelope.url ?? envelope.files[0]?.name ?? 'Capture') || 'Capture';
  const failedNow = status.state === 'failed';
  const code = failed?.code;
  return {
    key: capture.key,
    state: status.state,
    label: SAVE_STATE_LABELS[status.state],
    preview,
    createdAt: capture.createdAt,
    fileCount: envelope.files.length,
    totalBytes: capture.totalBytes,
    filesUploaded: envelope.files.filter((file) => capture.uploads.uploads[file.relPath]?.done === true).length,
    attempts: status.attempts,
    nextAttemptAt: status.nextAttemptAt,
    failureMessage: failedNow ? failureMessage(status.failure, code) : null,
    canRetry: failedNow && code !== 'staged-file-missing' && code !== 'text-too-large',
    canDiscard: true,
  };
}

export function describeUnreadable(entry: UnreadableCapture): CaptureEntryView {
  return {
    key: entry.key, state: 'unreadable', label: SAVE_STATE_LABELS.failed, preview: 'Unreadable capture', createdAt: entry.createdAt, fileCount: 0, totalBytes: 0, filesUploaded: 0, attempts: 0,
    nextAttemptAt: null, failureMessage: FAILURE_MESSAGES.unreadable, canRetry: false, canDiscard: true,
  };
}

/** Every entry of the queue as a row, oldest first: complete captures, then unreadable ones. */
export function describeQueue(scan: CaptureScan): CaptureEntryView[] {
  return [...scan.captures.map(describeCapture), ...scan.unreadable.map(describeUnreadable)].sort((a, b) => a.createdAt - b.createdAt);
}

export interface QueueSummary {
  /** Captures that still have to reach the Hub, failed ones included (the widget's "N waiting"). Incomplete copies are not counted. */
  readonly waiting: number;
  readonly locallySaved: number;
  readonly pendingUpload: number;
  readonly failed: number;
  /** The earliest time a waiting capture may be tried again, or null. */
  readonly nextAttemptAt: number | null;
}
export function summarizeQueue(scan: CaptureScan): QueueSummary {
  let locallySaved = 0;
  let pendingUpload = 0;
  let failed = scan.unreadable.length;
  let nextAttemptAt: number | null = null;
  for (const capture of scan.captures) {
    if (capture.status.state === 'locally-saved') locallySaved += 1;
    else if (capture.status.state === 'pending-upload') {
      pendingUpload += 1;
      if (capture.status.nextAttemptAt !== null && (nextAttemptAt === null || capture.status.nextAttemptAt < nextAttemptAt)) nextAttemptAt = capture.status.nextAttemptAt;
    } else failed += 1;
  }
  return { waiting: locallySaved + pendingUpload + failed, locallySaved, pendingUpload, failed, nextAttemptAt };
}

// --- App-open reconciliation ------------------------------------------------------------------------------------------------------------

/** The longest backoff the schedule can produce, with its jitter: a `nextAttemptAt` further away than this (a clock that jumped) is not trusted. */
const LONGEST_BACKOFF_MS = Math.ceil(Math.max(...CAPTURE_QUEUE_BACKOFF_SCHEDULE_MS) * 1.1);

export interface ReconcilePlan {
  /** Pending captures whose next attempt lies impossibly far ahead: it becomes "now". */
  readonly clearBackoff: readonly string[];
  /** Captures that can never be sent: a staged file is missing or its size changed, or the text is over the limit. */
  readonly fail: readonly { readonly key: string; readonly code: CaptureFailureCode; readonly failure: CaptureQueueFailure }[];
}

/**
 * Decides what the app must repair when it opens. `fileSizes` has, per capture key, the size each staged file has on disk now (`null` when missing). Pure: the caller reads the sizes.
 * A capture that is already `failed` is left alone (its owner decides), and nothing is ever deleted here.
 */
export function planReconcile(scan: CaptureScan, fileSizes: ReadonlyMap<string, ReadonlyMap<string, number | null>>, now: number): ReconcilePlan {
  const clearBackoff: string[] = [];
  const fail: { key: string; code: CaptureFailureCode; failure: CaptureQueueFailure }[] = [];
  for (const capture of scan.captures) {
    if (capture.status.state === 'failed') continue;
    const sizes = fileSizes.get(capture.key);
    const missing = capture.envelope.files.some((file) => sizes?.get(file.relPath) !== file.size);
    if (missing) {
      fail.push({ key: capture.key, code: 'staged-file-missing', failure: 'refused' });
      continue;
    }
    if (capture.envelope.text !== undefined && utf8ByteLength(capture.envelope.text) > CAPTURE_TEXT_MAX_BYTES) {
      fail.push({ key: capture.key, code: 'text-too-large', failure: 'too-large' });
      continue;
    }
    if (capture.status.nextAttemptAt !== null && capture.status.nextAttemptAt - now > LONGEST_BACKOFF_MS) clearBackoff.push(capture.key);
  }
  return { clearBackoff, fail };
}

export interface ReconcileResult {
  readonly scan: CaptureScan;
  readonly summary: QueueSummary;
  readonly entries: readonly CaptureEntryView[];
  readonly swept: { readonly partialsRemoved: number; readonly temporaryRemoved: number };
  readonly failedNow: number;
  readonly backoffCleared: number;
}

/**
 * The app-open pass (and after a share returns): sweep dead `.partial` copies and temporary files, read the queue, fail what can never be sent, trust no impossible backoff, and answer the
 * rows. Safe to run at any time and more than once; it never deletes a complete capture and never uploads.
 */
export async function reconcileCaptureQueue(store: CaptureQueueStore, now: number): Promise<ReconcileResult> {
  const swept = await store.sweep();
  const first = await store.scan();
  const sizes = new Map<string, Map<string, number | null>>();
  for (const capture of first.captures) {
    const bySize = new Map<string, number | null>();
    for (const file of capture.envelope.files) bySize.set(file.relPath, await store.fileSize(capture.key, file.relPath));
    sizes.set(capture.key, bySize);
  }
  const plan = planReconcile(first, sizes, now);
  for (const item of plan.fail) {
    const capture = first.captures.find((c) => c.key === item.key);
    if (capture === undefined) continue;
    await store.markFailed(item.key, { failure: item.failure, code: item.code, at: now }, { state: 'failed', attempts: capture.status.attempts, nextAttemptAt: null, failure: item.failure });
  }
  for (const key of plan.clearBackoff) {
    const capture = first.captures.find((c) => c.key === key);
    if (capture !== undefined) await store.setStatus(key, { ...capture.status, nextAttemptAt: null });
  }
  const scan = plan.fail.length + plan.clearBackoff.length === 0 ? first : await store.scan();
  return { scan, summary: summarizeQueue(scan), entries: describeQueue(scan), swept, failedNow: plan.fail.length, backoffCleared: plan.clearBackoff.length };
}
