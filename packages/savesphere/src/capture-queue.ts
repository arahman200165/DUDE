import type { SaveState } from './save-state.js';

/**
 * The capture queue state machine (32-SS3, Milestone 900; PD-164, PD-184, PD-187), pure: the web queue (an encrypted IndexedDB) drives it; the desktop queue (device-store table, Milestone 898) uses the
 * same vocabulary and the same backoff. No clock, timer or storage lives here: the caller passes the time and a jitter in 0..1 and stores the status it gets back.
 *
 * `locally saved` (in the queue, nothing sent, or an attempt paused because the owner is signed out) -> `pending upload` (being sent, or waiting for the next retry) -> leaves the queue as `saved to Hub`
 * (`null`: the entry is gone), or -> `failed`. `failed` is left only by the owner's `retry`. A retryable failure stays `pending-upload` with a `nextAttemptAt`; after `CAPTURE_QUEUE_MAX_ATTEMPTS`
 * failed attempts it becomes `failed` (`gave-up`).
 */
export type CaptureQueueState = Extract<SaveState, 'locally-saved' | 'pending-upload' | 'failed'>;

/** Why an entry is `failed`, a closed set the queue maps to a fixed sentence: the Hub refused it, it is too large for the Hub, it ran out of attempts. */
export const CAPTURE_QUEUE_FAILURES = ['refused', 'too-large', 'gave-up'] as const;
export type CaptureQueueFailure = (typeof CAPTURE_QUEUE_FAILURES)[number];

/** A capture that failed this many times is `failed`, whatever the cause. About three days at the capped delay. Equal to the desktop queue's cap. */
export const CAPTURE_QUEUE_MAX_ATTEMPTS = 20;

/** Delays after the 1st, 2nd, ... failed attempt; the last entry repeats. Equal to the desktop queue's schedule. */
export const CAPTURE_QUEUE_BACKOFF_SCHEDULE_MS: readonly number[] = [5_000, 30_000, 120_000, 600_000, 3_600_000, 21_600_000];

/** A queue entry (and an unclaimed capture waiting for its owner) that is older than this is dropped (PD-187: "or after 30 days"). */
export const CAPTURE_QUEUE_EXPIRY_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * How long to wait after the `attempt`th failure (1 based). `jitter` is a fraction in 0..1 from the caller: the delay moves by up to +-10 % so a Hub that comes back does not receive every queued
 * capture in the same second. Without it the schedule is exact.
 */
export function captureQueueBackoffMs(attempt: number, jitter?: number): number {
  const index = Math.min(Math.max(1, Math.floor(attempt)), CAPTURE_QUEUE_BACKOFF_SCHEDULE_MS.length) - 1;
  const base = CAPTURE_QUEUE_BACKOFF_SCHEDULE_MS[index] as number;
  if (jitter === undefined) return base;
  const j = Math.min(1, Math.max(0, jitter));
  return Math.round(base * (0.9 + 0.2 * j));
}

export interface CaptureQueueStatus {
  readonly state: CaptureQueueState;
  /** Failed send attempts so far. A paused attempt (signed out) does not count. */
  readonly attempts: number;
  /** Epoch milliseconds before which the entry is not tried again; null when it may be tried now. */
  readonly nextAttemptAt: number | null;
  /** Set only while `failed`. */
  readonly failure: CaptureQueueFailure | null;
}

export const NEW_CAPTURE_QUEUE_STATUS: CaptureQueueStatus = { state: 'locally-saved', attempts: 0, nextAttemptAt: null, failure: null };

export type CaptureQueueEvent =
  /** A send attempt began. */
  | { readonly type: 'attempt-started' }
  /** The Hub answered with any 2xx (the first receipt or a replay of it). The entry leaves the queue. */
  | { readonly type: 'sent' }
  /** A failure that may pass (the Hub is unreachable, a 5xx or 429, an upload session that was lost). */
  | { readonly type: 'attempt-failed'; readonly now: number; readonly jitter?: number }
  /** A failure that will not pass by waiting (a 4xx refusal, too large). */
  | { readonly type: 'refused'; readonly failure: Exclude<CaptureQueueFailure, 'gave-up'> }
  /** The attempt could not run because the owner is signed out (a 401): nothing was sent and nothing is counted. */
  | { readonly type: 'paused' }
  /** The owner pressed Retry on a failed entry. */
  | { readonly type: 'retry' };

/** The next status, or `null` when the entry is done and leaves the queue (`saved to Hub`). An event that does not apply leaves the status as it is. */
export function reduceCaptureQueue(status: CaptureQueueStatus, event: CaptureQueueEvent): CaptureQueueStatus | null {
  switch (event.type) {
    case 'sent':
      return null;
    case 'attempt-started':
      return status.state === 'failed' ? status : { ...status, state: 'pending-upload', nextAttemptAt: null };
    case 'attempt-failed': {
      if (status.state === 'failed') return status;
      const attempts = status.attempts + 1;
      if (attempts >= CAPTURE_QUEUE_MAX_ATTEMPTS) return { state: 'failed', attempts, nextAttemptAt: null, failure: 'gave-up' };
      return { state: 'pending-upload', attempts, nextAttemptAt: event.now + captureQueueBackoffMs(attempts, event.jitter), failure: null };
    }
    case 'refused':
      return status.state === 'failed' ? status : { state: 'failed', attempts: status.attempts + 1, nextAttemptAt: null, failure: event.failure };
    case 'paused':
      return status.state === 'failed' ? status : { ...status, state: 'locally-saved', nextAttemptAt: null };
    case 'retry':
      return status.state === 'failed' ? { state: 'pending-upload', attempts: 0, nextAttemptAt: null, failure: null } : status;
  }
}

/** Whether the runner may try the entry now: never a `failed` one (it waits for Retry), and not before its backoff is over. */
export function isCaptureQueueDue(status: CaptureQueueStatus, now: number, force = false): boolean {
  if (status.state === 'failed') return false;
  return force || status.nextAttemptAt === null || status.nextAttemptAt <= now;
}

/** True once an entry is older than `CAPTURE_QUEUE_EXPIRY_MS`. */
export function isCaptureQueueExpired(createdAt: number, now: number): boolean {
  return now - createdAt >= CAPTURE_QUEUE_EXPIRY_MS;
}

/** The earliest `nextAttemptAt` among entries that wait for a retry, or null when none does (the runner sets one timer for it). */
export function nextCaptureQueueWake(statuses: readonly CaptureQueueStatus[]): number | null {
  let wake: number | null = null;
  for (const status of statuses) {
    if (status.state === 'failed' || status.nextAttemptAt === null) continue;
    if (wake === null || status.nextAttemptAt < wake) wake = status.nextAttemptAt;
  }
  return wake;
}
