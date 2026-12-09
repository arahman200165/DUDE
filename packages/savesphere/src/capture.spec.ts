import { describe, expect, it } from 'vitest';
import {
  BOOKMARK_ARCHIVE_STATES, BOOKMARK_FETCH_STATES, CAPTURE_CHANNELS, CAPTURE_EVENT_KINDS, CAPTURE_RECEIPT_OUTCOMES, INBOX_REASONS, isCaptureChannel, isCaptureReceiptOutcome, isCaptureVersionKey, isInboxReason,
  type CaptureEnvelope, type CaptureResult,
} from './capture.js';
import { CAPTURE_TEXT_MAX_BYTES } from './limits.js';

describe('capture vocabulary', () => {
  it('names the twelve channels of PD-184 and no others', () => {
    expect([...CAPTURE_CHANNELS]).toEqual(['quick', 'share-android', 'share-pwa', 'drop', 'ingest', 'mail-forward', 'gmail', 'graph-mail', 'teams', 'imap', 'watch-folder', 'bookmarklet']);
    expect(new Set(CAPTURE_CHANNELS).size).toBe(12);
    expect(isCaptureChannel('gmail')).toBe(true);
    expect(isCaptureChannel('sms')).toBe(false);
    expect(isCaptureChannel(undefined)).toBe(false);
  });

  it('keeps the closed inbox reasons, receipt outcomes and event kinds', () => {
    expect([...INBOX_REASONS]).toEqual(['capture', 'duplicate', 'needs-review', 'import-report']);
    expect(isInboxReason('duplicate')).toBe(true);
    expect(isInboxReason('snoozed')).toBe(false);
    expect([...CAPTURE_RECEIPT_OUTCOMES]).toEqual(['created', 'seen-again']);
    expect(isCaptureReceiptOutcome('seen-again')).toBe(true);
    expect(isCaptureReceiptOutcome('duplicate')).toBe(false); // a replay is `duplicate: true` on the result, not an outcome
    expect([...CAPTURE_EVENT_KINDS]).toEqual(['captured', 'seen-again']);
  });

  it('keeps the bookmark progress states in step with the migration CHECKs', () => {
    expect([...BOOKMARK_FETCH_STATES]).toEqual(['pending', 'done', 'failed', 'blocked', 'skipped']);
    expect([...BOOKMARK_ARCHIVE_STATES]).toEqual(['none', 'pending', 'done', 'failed', 'refused']);
  });

  it('caps captured text at 256 KiB and types an envelope and its result', () => {
    expect(CAPTURE_TEXT_MAX_BYTES).toBe(262144);
    const envelope: CaptureEnvelope = { idempotencyKey: '0192f0f4-7b7a-7a3e-8e1a-4c1f9a6f2b11', channel: 'quick', text: 'hello' };
    const result: CaptureResult = { itemId: 'i', key: envelope.idempotencyKey, channel: envelope.channel, outcome: 'created', duplicate: false };
    expect(result.key).toBe(envelope.idempotencyKey);
  });

  it('accepts only a 64-character lowercase hex version key', () => {
    expect(isCaptureVersionKey('a'.repeat(64))).toBe(true);
    expect(isCaptureVersionKey('A'.repeat(64))).toBe(false);
    expect(isCaptureVersionKey('a'.repeat(63))).toBe(false);
    expect(isCaptureVersionKey(`${'a'.repeat(63)}g`)).toBe(false);
    expect(isCaptureVersionKey(undefined)).toBe(false);
    const envelope: CaptureEnvelope = { idempotencyKey: 'abcdefgh', channel: 'watch-folder', text: 'x', versionKey: 'a'.repeat(64) };
    expect(envelope.versionKey).toHaveLength(64);
  });
});
