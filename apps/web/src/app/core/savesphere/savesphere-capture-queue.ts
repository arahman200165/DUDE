import { InjectionToken, signal, type Signal } from '@angular/core';
import type { CaptureQueueFailure } from '@dude-devtools/savesphere/capture-queue';
import { SAVE_STATE_LABELS, type SaveState } from '@dude-devtools/savesphere/save-state';
import type { CaptureDraft } from './savesphere-capture';

/**
 * The "Waiting to upload" seam of the inbox (32-SS3, Milestone 899, PD-183, PD-184, PD-187). The inbox lists what the Hub holds; captures that are still in THIS browser's durable queue (the PWA queue
 * arrives in Milestone 900, the desktop and Android queues are their own screens) are shown above it from this interface, in the PD-164 vocabulary: `locally saved` (in the queue, nothing sent),
 * `pending upload` (being sent) or `failed` (the Hub refused it, or it ran out of attempts, and it waits for Retry or Discard). `saved to Hub` is the entry leaving the queue, so it never appears here.
 *
 * Milestone 899 provides only the interface, an empty default and the rendered section; Milestone 900 provides the real `CAPTURE_QUEUE_VIEW` (`SaveSphereCaptureQueueService`, Hub web only). Everything an entry
 * carries is display text the queue itself wrote (a title or file name, never a URL's content or a secret); a failure reason is a closed code the queue maps to a sentence.
 */
export type CaptureQueueState = Extract<SaveState, 'locally-saved' | 'pending-upload' | 'failed'>;

export interface CaptureQueueEntry {
  /** The capture's idempotency key (stable across retries); the list's `track` and the target of Retry and Discard. */
  readonly key: string;
  /** What the owner would call it: the first line of a text, the host of a link, a file name. */
  readonly label: string;
  /** "Text", "Link", "File", "3 files". */
  readonly kind: string;
  readonly state: CaptureQueueState;
  /** When it was captured here (ISO instant). */
  readonly capturedAt: string;
  /** How many send attempts have failed so far. */
  readonly attempts: number;
  /** A fixed sentence for `failed`, null otherwise. */
  readonly reason: string | null;
  /** Bytes still to send for a file capture, when known. */
  readonly bytes?: number;
}

export interface CaptureQueueView {
  /** The queue now, oldest first. */
  readonly entries: Signal<readonly CaptureQueueEntry[]>;
  /** Sends a `failed` entry again now. */
  retry?(key: string): void;
  /** Removes an entry from the queue (and its staged bytes). Never called without the owner asking for it. */
  discard?(key: string): void;
}

/** The fixed sentence for a `failed` entry (never the Hub's own words or the capture's content). */
export const CAPTURE_FAILURE_MESSAGES: Readonly<Record<CaptureQueueFailure, string>> = {
  refused: 'The Hub refused this capture. Retry it, or discard it.',
  'too-large': 'This capture is too large for the Hub to accept. Discard it, or retry once the limit has changed.',
  'gave-up': 'This capture could not be uploaded after many tries. Retry it when the Hub is reachable, or discard it.',
};

/** What the owner would call a capture, from its own (unsealed) fields: the title, else the first line of the text, else the host of the link, else the first file name. Cut to 80 characters. */
export function describeCaptureLabel(draft: { readonly title?: string; readonly text?: string; readonly url?: string }, fileNames: readonly string[]): string {
  const clip = (value: string): string => (value.length <= 80 ? value : `${value.slice(0, 79)}…`);
  const title = draft.title?.trim();
  if (title !== undefined && title !== '') return clip(title);
  const firstLine = draft.text?.split('\n').map((line) => line.trim()).find((line) => line !== '');
  if (firstLine !== undefined) return clip(firstLine);
  if (draft.url !== undefined) {
    try {
      return clip(new URL(draft.url).hostname.replace(/^www\./, ''));
    } catch {
      return 'Link';
    }
  }
  const name = fileNames.find((candidate) => candidate.trim() !== '');
  return name === undefined ? 'Capture' : clip(name);
}

/** "Text", "Link", "File", "3 files". */
export function describeCaptureKind(draft: { readonly url?: string }, fileCount: number): string {
  if (fileCount > 1) return `${fileCount} files`;
  if (fileCount === 1) return 'File';
  return draft.url === undefined ? 'Text' : 'Link';
}

/** The queue this build has: none. Milestone 900 overrides the token on the Hub web build. */
export const EMPTY_CAPTURE_QUEUE: CaptureQueueView = { entries: signal<readonly CaptureQueueEntry[]>([]).asReadonly() };

export const CAPTURE_QUEUE_VIEW = new InjectionToken<CaptureQueueView>('CAPTURE_QUEUE_VIEW', { providedIn: 'root', factory: () => EMPTY_CAPTURE_QUEUE });

export const queueStateLabel = (state: CaptureQueueState): string => SAVE_STATE_LABELS[state];

/** One sentence for the section heading and the live region: how many wait and how many failed. */
export function describeQueue(entries: readonly CaptureQueueEntry[]): string {
  const failed = entries.filter((entry) => entry.state === 'failed').length;
  const waiting = entries.length - failed;
  const parts: string[] = [];
  if (waiting > 0) parts.push(`${waiting} waiting to upload`);
  if (failed > 0) parts.push(`${failed} failed`);
  return parts.join(', ');
}

/** One queued capture, unsealed, as "Export as a file" and the sign-out flow read it. The files are real `File`s (null when one cannot be opened). */
export interface QueuedCaptureContent {
  readonly draft: CaptureDraft;
  readonly files: ReadonlyArray<{ readonly name: string; readonly type: string; readonly size: number; readonly lastModified: number; readonly file: File | null }>;
}

/**
 * What the sign-out flow, the different-owner prompt and the sign-in notice need of the Hub web build's queue (32-SS3, Milestone 900 part B; PD-187). `null` (the default) on every build that has no
 * queue, so nothing there changes; `provideSaveSphereCaptureQueue()` provides the real service (through the lazy facade). The flow never reads capture content except to export it on the owner's explicit request.
 */
export interface CaptureQueueControl {
  readonly entries: Signal<readonly CaptureQueueEntry[]>;
  readonly count: Signal<number>;
  /** The hash tag of the owner the queue belongs to (null while empty or unclaimed). */
  readonly ownerBinding: Signal<string | null>;
  /** True after a 401: the queue is kept and uploads resume when the same owner signs in again. */
  readonly needsSignIn: Signal<boolean>;
  /** True while the queue belongs to a DIFFERENT owner than the signed-in one: nothing uploads until the owner exports or discards it. */
  readonly ownerConflict: Signal<boolean>;
  /** Reads the queue from the browser again (another tab or the share-target worker may have added to it). */
  refresh(): Promise<void>;
  readAll(): Promise<readonly QueuedCaptureContent[]>;
  /** Discards the whole queue and its key. Never throws. */
  wipe(): Promise<void>;
  /** After a discard for a different owner: bind the new owner and resume. */
  resumeAfterOwnerChange(): Promise<void>;
}

export const CAPTURE_QUEUE_CONTROL = new InjectionToken<CaptureQueueControl | null>('CAPTURE_QUEUE_CONTROL', { providedIn: 'root', factory: () => null });
