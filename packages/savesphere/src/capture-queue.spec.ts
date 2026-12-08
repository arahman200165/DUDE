import { describe, expect, it } from 'vitest';
import {
  CAPTURE_QUEUE_BACKOFF_SCHEDULE_MS, CAPTURE_QUEUE_EXPIRY_MS, CAPTURE_QUEUE_MAX_ATTEMPTS, NEW_CAPTURE_QUEUE_STATUS,
  captureQueueBackoffMs, isCaptureQueueDue, isCaptureQueueExpired, nextCaptureQueueWake, reduceCaptureQueue,
  type CaptureQueueStatus,
} from './capture-queue.js';

const NOW = 1_000_000;

describe('captureQueueBackoffMs', () => {
  it('follows the schedule and repeats the last delay', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 40].map((n) => captureQueueBackoffMs(n))).toEqual([5_000, 30_000, 120_000, 600_000, 3_600_000, 21_600_000, 21_600_000, 21_600_000]);
    expect(CAPTURE_QUEUE_BACKOFF_SCHEDULE_MS).toHaveLength(6);
  });
  it('moves by at most 10 percent with a jitter and clamps nonsense', () => {
    expect(captureQueueBackoffMs(1, 0)).toBe(4_500);
    expect(captureQueueBackoffMs(1, 1)).toBe(5_500);
    expect(captureQueueBackoffMs(1, 0.5)).toBe(5_000);
    expect(captureQueueBackoffMs(1, 7)).toBe(5_500);
    expect(captureQueueBackoffMs(0)).toBe(5_000);
  });
});

describe('reduceCaptureQueue', () => {
  it('goes locally saved, pending upload, then leaves the queue on a 2xx', () => {
    const sending = reduceCaptureQueue(NEW_CAPTURE_QUEUE_STATUS, { type: 'attempt-started' });
    expect(sending).toEqual({ state: 'pending-upload', attempts: 0, nextAttemptAt: null, failure: null });
    expect(reduceCaptureQueue(sending as CaptureQueueStatus, { type: 'sent' })).toBeNull();
  });

  it('keeps a retryable failure pending upload with a backoff and counts it', () => {
    const first = reduceCaptureQueue(NEW_CAPTURE_QUEUE_STATUS, { type: 'attempt-failed', now: NOW, jitter: 0.5 }) as CaptureQueueStatus;
    expect(first).toEqual({ state: 'pending-upload', attempts: 1, nextAttemptAt: NOW + 5_000, failure: null });
    const second = reduceCaptureQueue(first, { type: 'attempt-failed', now: NOW + 5_000 }) as CaptureQueueStatus;
    expect(second.attempts).toBe(2);
    expect(second.nextAttemptAt).toBe(NOW + 5_000 + 30_000);
  });

  it('gives up after the attempt cap and then stays failed until Retry', () => {
    let status: CaptureQueueStatus = { state: 'pending-upload', attempts: CAPTURE_QUEUE_MAX_ATTEMPTS - 1, nextAttemptAt: null, failure: null };
    status = reduceCaptureQueue(status, { type: 'attempt-failed', now: NOW }) as CaptureQueueStatus;
    expect(status).toEqual({ state: 'failed', attempts: CAPTURE_QUEUE_MAX_ATTEMPTS, nextAttemptAt: null, failure: 'gave-up' });
    expect(reduceCaptureQueue(status, { type: 'attempt-started' })).toBe(status);
    expect(reduceCaptureQueue(status, { type: 'attempt-failed', now: NOW })).toBe(status);
    expect(reduceCaptureQueue(status, { type: 'paused' })).toBe(status);
  });

  it('a refusal is permanent: failed with its reason, left only by Retry, which starts the count over', () => {
    const failed = reduceCaptureQueue({ ...NEW_CAPTURE_QUEUE_STATUS, state: 'pending-upload' }, { type: 'refused', failure: 'refused' }) as CaptureQueueStatus;
    expect(failed.state).toBe('failed');
    expect(failed.failure).toBe('refused');
    expect(isCaptureQueueDue(failed, NOW, true)).toBe(false);
    expect(reduceCaptureQueue(failed, { type: 'retry' })).toEqual({ state: 'pending-upload', attempts: 0, nextAttemptAt: null, failure: null });
    expect(reduceCaptureQueue(NEW_CAPTURE_QUEUE_STATUS, { type: 'retry' })).toBe(NEW_CAPTURE_QUEUE_STATUS);
  });

  it('a pause (signed out) sends nothing, counts nothing and returns to locally saved', () => {
    const pending: CaptureQueueStatus = { state: 'pending-upload', attempts: 3, nextAttemptAt: NOW + 10, failure: null };
    expect(reduceCaptureQueue(pending, { type: 'paused' })).toEqual({ state: 'locally-saved', attempts: 3, nextAttemptAt: null, failure: null });
  });
});

describe('due, expiry and wake', () => {
  it('is due when its backoff is over, or when forced, and never when failed', () => {
    const waiting: CaptureQueueStatus = { state: 'pending-upload', attempts: 1, nextAttemptAt: NOW + 100, failure: null };
    expect(isCaptureQueueDue(NEW_CAPTURE_QUEUE_STATUS, NOW)).toBe(true);
    expect(isCaptureQueueDue(waiting, NOW)).toBe(false);
    expect(isCaptureQueueDue(waiting, NOW + 100)).toBe(true);
    expect(isCaptureQueueDue(waiting, NOW, true)).toBe(true);
  });
  it('expires after 30 days', () => {
    expect(isCaptureQueueExpired(NOW, NOW + CAPTURE_QUEUE_EXPIRY_MS - 1)).toBe(false);
    expect(isCaptureQueueExpired(NOW, NOW + CAPTURE_QUEUE_EXPIRY_MS)).toBe(true);
  });
  it('wakes at the earliest retry time, ignoring failed and ready entries', () => {
    const waiting = (at: number): CaptureQueueStatus => ({ state: 'pending-upload', attempts: 1, nextAttemptAt: at, failure: null });
    expect(nextCaptureQueueWake([])).toBeNull();
    expect(nextCaptureQueueWake([NEW_CAPTURE_QUEUE_STATUS, { state: 'failed', attempts: 2, nextAttemptAt: 5, failure: 'refused' }])).toBeNull();
    expect(nextCaptureQueueWake([waiting(900), waiting(300), waiting(500)])).toBe(300);
  });
});
