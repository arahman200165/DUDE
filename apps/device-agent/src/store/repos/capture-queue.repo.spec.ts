import { afterEach, describe, expect, it } from 'vitest';
import { allRows, transaction } from '@dude-devtools/sqlite-store';
import { cleanupTemp, openReady, tempDir } from '../../testing/test-utils.js';
import {
  allCaptureKeys, deleteCapture, resetInterruptedFiles, CAPTURE_BACKOFF_SCHEDULE_MS, CAPTURE_ENVELOPE_JSON_MAX_BYTES, CAPTURE_MAX_ATTEMPTS, CAPTURE_QUEUE_MAX_ROWS, captureBackoffMs, captureCounts, enqueueCapture, forgetWatch, getCapture,
  getWatchEntry, listCaptures, listPending, listWatchEntries, markFile, markState, purgeCompleted, recordAttemptFailure, recordWatchObservation, retryFailed,
} from './capture-queue.repo.js';

afterEach(cleanupTemp);
const db = () => openReady(tempDir()).db;
const DAY = 86_400_000;
const T = 1_800_000_000_000;
const key = (n: number): string => `capture-key-${String(n).padStart(4, '0')}`;
const file = (n: number) => ({ path: `C:/stage/${n}.bin`, name: `${n}.bin`, mime: 'application/octet-stream', size: n });
const SHA = 'a'.repeat(64);

describe('capture queue: enqueue', () => {
  it('writes the capture, its files and the first state together, and is idempotent on the key', () => {
    const d = db();
    expect(enqueueCapture(d, { idempotencyKey: key(1), channel: 'quick', envelope: { text: 'hello', url: 'https://example.com' }, files: [file(1), { ...file(2), sha256: SHA }], now: T })).toEqual({ ok: true, created: true });
    expect(getCapture(d, key(1))).toEqual({
      idempotencyKey: key(1), channel: 'quick', envelope: { text: 'hello', url: 'https://example.com' }, state: 'locally-saved', attempts: 0, nextAttemptAt: null, errorCode: null,
      itemId: null, createdAt: T, updatedAt: T, completedAt: null,
      files: [
        { ordinal: 0, path: 'C:/stage/1.bin', name: '1.bin', mime: 'application/octet-stream', size: 1, sha256: null, uploadId: null, state: 'staged' },
        { ordinal: 1, path: 'C:/stage/2.bin', name: '2.bin', mime: 'application/octet-stream', size: 2, sha256: SHA, uploadId: null, state: 'staged' },
      ],
    });
    // The same key again changes nothing, whatever it carries.
    expect(enqueueCapture(d, { idempotencyKey: key(1), channel: 'drop', envelope: { text: 'other' }, files: [], now: T + 5 })).toEqual({ ok: true, created: false });
    expect(getCapture(d, key(1))).toMatchObject({ channel: 'quick', envelope: { text: 'hello', url: 'https://example.com' }, updatedAt: T });
    expect(captureCounts(d)).toMatchObject({ 'locally-saved': 1 });
  });

  it('refuses a bad key, channel, file or envelope without leaving a partial row', () => {
    const d = db();
    const base = { idempotencyKey: key(2), channel: 'quick', envelope: { text: 'x' }, now: T };
    expect(enqueueCapture(d, { ...base, idempotencyKey: 'short' })).toEqual({ ok: false, error: 'invalid' });
    expect(enqueueCapture(d, { ...base, channel: 'carrier-pigeon' })).toEqual({ ok: false, error: 'invalid' });
    expect(enqueueCapture(d, { ...base, envelope: undefined })).toEqual({ ok: false, error: 'invalid' });
    expect(enqueueCapture(d, { ...base, files: [{ ...file(1), sha256: 'nothex' }] })).toEqual({ ok: false, error: 'invalid' });
    expect(enqueueCapture(d, { ...base, files: [{ ...file(1), size: -1 }] })).toEqual({ ok: false, error: 'invalid' });
    expect(enqueueCapture(d, { ...base, files: Array.from({ length: 21 }, (_, i) => file(i)) })).toEqual({ ok: false, error: 'invalid' });
    expect(enqueueCapture(d, { ...base, envelope: { text: 'x'.repeat(CAPTURE_ENVELOPE_JSON_MAX_BYTES) } })).toEqual({ ok: false, error: 'too-large' });
    expect(allRows(d.prepare('SELECT 1 FROM capture_queue'))).toEqual([]);
    expect(allRows(d.prepare('SELECT 1 FROM capture_queue_files'))).toEqual([]);
  });

  it('stops at the queue ceiling for captures that still need the Hub, and counts completed ones as free', () => {
    const d = db();
    const insert = d.prepare("INSERT INTO capture_queue(idempotency_key, channel, envelope_json, state, created_at, updated_at) VALUES(?, 'quick', '{}', ?, 1, 1)");
    transaction(d, () => { for (let i = 0; i < CAPTURE_QUEUE_MAX_ROWS; i++) insert.run(`bulk-key-${i}`, i === 0 ? 'saved-to-hub' : 'locally-saved'); });
    expect(enqueueCapture(d, { idempotencyKey: key(4), channel: 'quick', envelope: { a: 1 }, now: T })).toEqual({ ok: true, created: true });
    expect(enqueueCapture(d, { idempotencyKey: key(5), channel: 'quick', envelope: { a: 1 }, now: T })).toEqual({ ok: false, error: 'queue-full' });
  });
});

describe('capture queue: states, schedule and listing', () => {
  it('lists what is due oldest first and hides what waits for its retry time', () => {
    const d = db();
    for (let i = 1; i <= 3; i++) enqueueCapture(d, { idempotencyKey: key(i), channel: 'quick', envelope: { i }, now: T + i });
    markState(d, key(2), 'pending-upload', { now: T + 10, nextAttemptAt: T + 1000 });
    expect(listPending(d, T + 500).map((c) => c.idempotencyKey)).toEqual([key(1), key(3)]);
    expect(listPending(d, T + 1000).map((c) => c.idempotencyKey)).toEqual([key(1), key(2), key(3)]);
    expect(listPending(d, T + 1000, 2)).toHaveLength(2);
    expect(captureCounts(d)).toMatchObject({ 'locally-saved': 2, 'pending-upload': 1, nextAttemptAt: T + 1000 });
  });

  it('follows locally saved -> pending upload -> saved to Hub and refuses a move the machine does not allow', () => {
    const d = db();
    enqueueCapture(d, { idempotencyKey: key(1), channel: 'quick', envelope: { a: 1 }, now: T });
    expect(markState(d, key(1), 'pending-upload', { now: T + 1 })).toEqual({ ok: true });
    expect(markState(d, key(1), 'saved-to-hub', { now: T + 2, itemId: 'item-9' })).toEqual({ ok: true });
    expect(getCapture(d, key(1))).toMatchObject({ state: 'saved-to-hub', itemId: 'item-9', completedAt: T + 2, nextAttemptAt: null, errorCode: null });
    expect(markState(d, key(1), 'pending-upload', { now: T + 3 })).toEqual({ ok: false, error: 'illegal-transition' });
    expect(markState(d, key(1), 'failed', { now: T + 3, errorCode: 'x' })).toEqual({ ok: false, error: 'illegal-transition' });
    expect(markState(d, 'nonexistent-key', 'failed', { now: T })).toEqual({ ok: false, error: 'unknown' });
    expect(listPending(d, T + 100)).toEqual([]);
  });

  it('only the owner retry leaves failed', () => {
    const d = db();
    enqueueCapture(d, { idempotencyKey: key(1), channel: 'watch-folder', envelope: { a: 1 }, files: [file(1)], now: T });
    markFile(d, key(1), 0, { state: 'failed' });
    markState(d, key(1), 'failed', { now: T + 1, errorCode: 'too-large' });
    expect(getCapture(d, key(1))).toMatchObject({ state: 'failed', errorCode: 'too-large' });
    expect(markState(d, key(1), 'pending-upload', { now: T + 2 })).toEqual({ ok: false, error: 'illegal-transition' });
    expect(listPending(d, T + 1e9)).toEqual([]);
    expect(listCaptures(d).map((c) => c.state)).toEqual(['failed']);
    expect(retryFailed(d, key(1), T + 3)).toEqual({ ok: true });
    expect(getCapture(d, key(1))).toMatchObject({ state: 'pending-upload', attempts: 0, errorCode: null, nextAttemptAt: null, files: [{ state: 'staged' }] });
    expect(retryFailed(d, key(1), T + 4)).toEqual({ ok: false, error: 'illegal-transition' });
  });

  it('schedules retries on the backoff, then gives up on a hard error or the attempt limit', () => {
    const d = db();
    enqueueCapture(d, { idempotencyKey: key(1), channel: 'quick', envelope: { a: 1 }, now: T });
    expect(recordAttemptFailure(d, key(1), { now: T, errorCode: 'hub-offline', retryable: true })).toEqual({ ok: true, state: 'pending-upload', attempts: 1, nextAttemptAt: T + 5_000 });
    expect(recordAttemptFailure(d, key(1), { now: T + 5_000, errorCode: 'hub-offline', retryable: true })).toEqual({ ok: true, state: 'pending-upload', attempts: 2, nextAttemptAt: T + 5_000 + 30_000 });
    expect(getCapture(d, key(1))).toMatchObject({ state: 'pending-upload', errorCode: 'hub-offline' });
    expect(recordAttemptFailure(d, key(1), { now: T, errorCode: 'refused', retryable: false })).toEqual({ ok: true, state: 'failed', attempts: 3, nextAttemptAt: null });
    expect(recordAttemptFailure(d, key(1), { now: T, errorCode: 'again', retryable: true })).toEqual({ ok: false, error: 'illegal-transition' });

    enqueueCapture(d, { idempotencyKey: key(2), channel: 'quick', envelope: { a: 1 }, now: T });
    expect(recordAttemptFailure(d, key(2), { now: T, errorCode: 'e', retryable: true, maxAttempts: 2 })).toMatchObject({ state: 'pending-upload', attempts: 1 });
    expect(recordAttemptFailure(d, key(2), { now: T, errorCode: 'e', retryable: true, maxAttempts: 2 })).toMatchObject({ state: 'failed', attempts: 2 });
    expect(CAPTURE_MAX_ATTEMPTS).toBe(20);
    expect(recordAttemptFailure(d, 'nonexistent-key', { now: T, errorCode: 'e', retryable: true })).toEqual({ ok: false, error: 'unknown' });
  });

  it('records a file upload and its progress', () => {
    const d = db();
    enqueueCapture(d, { idempotencyKey: key(1), channel: 'quick', envelope: { a: 1 }, files: [file(1), file(2)], now: T });
    expect(markFile(d, key(1), 1, { state: 'uploading', uploadId: 'upload-77' })).toBe(true);
    expect(markFile(d, key(1), 1, { state: 'uploaded', sha256: SHA })).toBe(true);
    expect(markFile(d, key(1), 7, { state: 'uploaded' })).toBe(false);
    expect(markFile(d, key(1), 0, { sha256: 'bad' })).toBe(false);
    expect(markFile(d, key(1), 0, {})).toBe(false);
    expect(getCapture(d, key(1))?.files).toMatchObject([{ state: 'staged', uploadId: null }, { state: 'uploaded', uploadId: 'upload-77', sha256: SHA }]);
  });

  it('keeps the envelope and error out of the counts', () => {
    const d = db();
    enqueueCapture(d, { idempotencyKey: key(1), channel: 'quick', envelope: { text: 'a private thought' }, now: T });
    expect(JSON.stringify(captureCounts(d))).not.toContain('private');
  });
});

describe('capture queue: backoff helper', () => {
  it('follows the schedule, repeats the last delay and bounds the jitter to 10 percent', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 50].map((n) => captureBackoffMs(n))).toEqual([5_000, 30_000, 120_000, 600_000, 3_600_000, 21_600_000, 21_600_000, 21_600_000]);
    expect(captureBackoffMs(0)).toBe(5_000);
    expect(captureBackoffMs(1, 0)).toBe(4_500);
    expect(captureBackoffMs(1, 0.5)).toBe(5_000);
    expect(captureBackoffMs(1, 1)).toBe(5_500);
    expect(captureBackoffMs(2, 9)).toBe(33_000);
    expect(CAPTURE_BACKOFF_SCHEDULE_MS.every((v, i, a) => i === 0 || v > a[i - 1])).toBe(true);
  });
});

describe('capture queue: purge', () => {
  it('removes completed captures older than the keep window with their files, returns their staged paths and never touches pending or failed ones', () => {
    const d = db();
    enqueueCapture(d, { idempotencyKey: key(1), channel: 'quick', envelope: { a: 1 }, files: [file(1), file(2)], now: T });
    enqueueCapture(d, { idempotencyKey: key(2), channel: 'quick', envelope: { a: 1 }, files: [file(3)], now: T });
    enqueueCapture(d, { idempotencyKey: key(3), channel: 'quick', envelope: { a: 1 }, now: T });
    enqueueCapture(d, { idempotencyKey: key(4), channel: 'quick', envelope: { a: 1 }, files: [file(4)], now: T });
    markState(d, key(1), 'saved-to-hub', { now: T, itemId: 'i1' });
    markState(d, key(2), 'saved-to-hub', { now: T + 6 * DAY, itemId: 'i2' });
    markState(d, key(4), 'failed', { now: T, errorCode: 'e' });
    const now = T + 8 * DAY;
    expect(purgeCompleted(d, now)).toEqual({ deleted: 1, stagedPaths: ['C:/stage/1.bin', 'C:/stage/2.bin'] });
    expect(getCapture(d, key(1))).toBeNull();
    expect(allRows(d.prepare("SELECT 1 FROM capture_queue_files WHERE idempotency_key = ?"), key(1))).toEqual([]);
    expect(['locally-saved', 'failed'].every((s) => listCaptures(d, { states: [s as 'failed'] }).length === 1)).toBe(true);
    expect(getCapture(d, key(2))).not.toBeNull();
    // A shorter window takes the newer one too; the key may then be captured again.
    expect(purgeCompleted(d, now, 1)).toEqual({ deleted: 1, stagedPaths: ['C:/stage/3.bin'] });
    expect(enqueueCapture(d, { idempotencyKey: key(1), channel: 'quick', envelope: { a: 2 }, now })).toEqual({ ok: true, created: true });
  });
});

describe('watch journal (PD-194)', () => {
  const entry = (path: string, extra: Partial<Parameters<typeof recordWatchObservation>[1]> = {}): Parameters<typeof recordWatchObservation>[1] => ({
    deviceId: 'dev-1', folderId: 'folder-1', path, size: 10, mtimeMs: 1000, contentHash: SHA, outcome: 'captured', reason: null, capturedKey: key(1), seenAt: T, ...extra,
  });

  it('keeps one row per device, folder and path and replaces it with the latest observation', () => {
    const d = db();
    expect(recordWatchObservation(d, entry('C:/w/a.md'))).toBe(true);
    expect(getWatchEntry(d, 'dev-1', 'folder-1', 'C:/w/a.md')).toEqual(entry('C:/w/a.md'));
    expect(recordWatchObservation(d, entry('C:/w/a.md', { size: 12, mtimeMs: 2000.7, contentHash: 'b'.repeat(64), outcome: 'new-version', capturedKey: key(2), seenAt: T + 1 }))).toBe(true);
    expect(getWatchEntry(d, 'dev-1', 'folder-1', 'C:/w/a.md')).toMatchObject({ size: 12, mtimeMs: 2000, outcome: 'new-version', capturedKey: key(2), seenAt: T + 1 });
    // An unchanged re-scan does not forget which capture the file made.
    recordWatchObservation(d, entry('C:/w/a.md', { size: 12, mtimeMs: 2000, contentHash: 'b'.repeat(64), outcome: 'unchanged', capturedKey: null, seenAt: T + 2 }));
    expect(getWatchEntry(d, 'dev-1', 'folder-1', 'C:/w/a.md')).toMatchObject({ outcome: 'unchanged', capturedKey: key(2) });
    expect(allRows(d.prepare('SELECT 1 FROM watch_journal'))).toHaveLength(1);
  });

  it('lists a folder by path, separates devices and folders, and forgets a file or a folder', () => {
    const d = db();
    recordWatchObservation(d, entry('C:/w/b.md', { outcome: 'baseline', capturedKey: null, contentHash: null }));
    recordWatchObservation(d, entry('C:/w/a.md'));
    recordWatchObservation(d, entry('C:/w/a.md', { folderId: 'folder-2' }));
    recordWatchObservation(d, entry('C:/w/a.md', { deviceId: 'dev-2' }));
    expect(listWatchEntries(d, 'dev-1', 'folder-1').map((e) => e.path)).toEqual(['C:/w/a.md', 'C:/w/b.md']);
    expect(forgetWatch(d, 'dev-1', 'folder-1', 'C:/w/a.md')).toBe(1);
    expect(forgetWatch(d, 'dev-1', 'folder-1')).toBe(1);
    expect(listWatchEntries(d, 'dev-1', 'folder-2')).toHaveLength(1);
    expect(listWatchEntries(d, 'dev-2', 'folder-1')).toHaveLength(1);
  });

  it('refuses a malformed observation', () => {
    const d = db();
    expect(recordWatchObservation(d, entry('C:/w/a.md', { outcome: 'weird' as never }))).toBe(false);
    expect(recordWatchObservation(d, entry('C:/w/a.md', { contentHash: 'short' }))).toBe(false);
    expect(recordWatchObservation(d, entry('C:/w/a.md', { size: -1 }))).toBe(false);
    expect(recordWatchObservation(d, entry('', {}))).toBe(false);
    expect(recordWatchObservation(d, entry('C:/w/a.md', { capturedKey: 'x' }))).toBe(false);
    expect(allRows(d.prepare('SELECT 1 FROM watch_journal'))).toEqual([]);
  });
});

describe('capture queue: recovery and discard helpers (Milestone 901)', () => {
  it('resets files that were uploading back to staged and keeps their upload id', () => {
    const d = db();
    enqueueCapture(d, { idempotencyKey: key(9), channel: 'quick', envelope: { text: 'x' }, files: [file(1), file(2)], now: T });
    markFile(d, key(9), 0, { state: 'uploading', uploadId: 'upload-1' });
    markFile(d, key(9), 1, { state: 'uploaded', uploadId: 'upload-2' });
    expect(resetInterruptedFiles(d)).toBe(1);
    expect(getCapture(d, key(9))?.files.map((f) => [f.state, f.uploadId])).toEqual([['staged', 'upload-1'], ['uploaded', 'upload-2']]);
  });

  it('deletes one capture in any state and returns its staged paths', () => {
    const d = db();
    enqueueCapture(d, { idempotencyKey: key(10), channel: 'drop', envelope: { text: 'x' }, files: [file(1)], now: T });
    enqueueCapture(d, { idempotencyKey: key(11), channel: 'drop', envelope: { text: 'y' }, now: T });
    expect(allCaptureKeys(d).sort()).toEqual([key(10), key(11)]);
    expect(deleteCapture(d, key(10))).toEqual(['C:/stage/1.bin']);
    expect(deleteCapture(d, key(10))).toBeNull();
    expect(allCaptureKeys(d)).toEqual([key(11)]);
  });
});
