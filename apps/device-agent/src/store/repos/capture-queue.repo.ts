import { WATCH_JOURNAL_OUTCOMES, WATCH_JOURNAL_REASONS } from '@dude-devtools/contracts';
import type { WatchJournalOutcome, WatchJournalReason } from '@dude-devtools/contracts';
import { CAPTURE_CHANNELS } from '@dude-devtools/savesphere';
import type { SaveState } from '@dude-devtools/savesphere';
import { allRows, getRow, transaction } from '@dude-devtools/sqlite-store';
import type { Db } from '@dude-devtools/sqlite-store';

/**
 * The desktop capture queue and the watch journal (32-SS3, Milestone 898, PD-184, PD-194; tables from device-store migration 0007). Pure persistence: no network, no timers, no files
 * and no service wiring (Milestone 901 builds the runner and the window on these). The caller supplies the clock, so every schedule is testable.
 *
 * The queue holds the user's captured content (`envelope_json` carries the text, `path` a staged copy). Nothing here ever returns it through a count or a log line, and the table
 * is `local-only` (never synced, never in diagnostics). A function that must hand the runner something to delete from disk (`purgeCompleted`) returns the staged paths; the repository
 * itself never touches the file system.
 *
 * State machine (PD-164 vocabulary): `locally-saved` -> `pending-upload` -> `saved-to-hub`, or -> `failed`. `failed` leaves only through `retryFailed` (the owner's choice).
 * `saved-to-hub` is terminal and is purged after `CAPTURE_COMPLETED_KEEP_DAYS`. A retryable failure (`recordAttemptFailure`) stays `pending-upload` with a `next_attempt_at`.
 */

export const CAPTURE_QUEUE_MAX_ROWS = 10_000;
/** The envelope as JSON: text is capped at 256 KiB by the contract (PD-184); the rest of the envelope is small. */
export const CAPTURE_ENVELOPE_JSON_MAX_BYTES = 512 * 1024;
export const CAPTURE_FILES_MAX = 20;
export const CAPTURE_COMPLETED_KEEP_DAYS = 7;
/** A capture that failed this many times is `failed`, whatever the cause. About three days at the capped delay. */
export const CAPTURE_MAX_ATTEMPTS = 20;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Delays after the 1st, 2nd, ... failed attempt; the last entry repeats. */
export const CAPTURE_BACKOFF_SCHEDULE_MS: readonly number[] = [5_000, 30_000, 120_000, 600_000, 3_600_000, 21_600_000];

/**
 * How long to wait after the `attempt`th failure (1 based). `jitter` is a fraction of 0..1 from the caller (a random source or 0.5 in a spec): the delay moves by up to +-10 % so
 * a Hub that comes back does not receive every queued capture in the same second. Without it the schedule is exact.
 */
export function captureBackoffMs(attempt: number, jitter?: number): number {
  const index = Math.min(Math.max(1, Math.floor(attempt)), CAPTURE_BACKOFF_SCHEDULE_MS.length) - 1;
  const base = CAPTURE_BACKOFF_SCHEDULE_MS[index];
  if (jitter === undefined) return base;
  const j = Math.min(1, Math.max(0, jitter));
  return Math.round(base * (0.9 + 0.2 * j));
}

export type CaptureFileState = 'staged' | 'uploading' | 'uploaded' | 'failed';

export interface CaptureFileInput {
  /** The staged copy on disk (never the watched source). */
  path: string;
  name: string;
  mime: string;
  size: number;
  sha256?: string | null;
}
export interface CaptureFileRow {
  ordinal: number;
  path: string;
  name: string;
  mime: string;
  size: number;
  sha256: string | null;
  uploadId: string | null;
  state: CaptureFileState;
}

export interface CaptureRow {
  idempotencyKey: string;
  channel: string;
  /** The `CaptureEnvelope` as it will be posted. */
  envelope: unknown;
  state: SaveState;
  attempts: number;
  nextAttemptAt: number | null;
  errorCode: string | null;
  itemId: string | null;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
  files: CaptureFileRow[];
}

export type EnqueueResult =
  | { ok: true; created: boolean }
  | { ok: false; error: 'invalid' | 'too-large' | 'queue-full' };

interface QueueRow {
  idempotency_key: string; channel: string; envelope_json: string; state: SaveState; attempts: number; next_attempt_at: number | null; error_code: string | null;
  item_id: string | null; created_at: number; updated_at: number; completed_at: number | null;
}
interface FileRow { idempotency_key: string; ordinal: number; path: string; name: string; mime: string; size: number; sha256: string | null; upload_id: string | null; state: CaptureFileState }

const toFile = (r: FileRow): CaptureFileRow => ({ ordinal: r.ordinal, path: r.path, name: r.name, mime: r.mime, size: r.size, sha256: r.sha256, uploadId: r.upload_id, state: r.state });

function hydrate(db: Db, rows: readonly QueueRow[]): CaptureRow[] {
  const files = new Map<string, CaptureFileRow[]>();
  const select = db.prepare('SELECT * FROM capture_queue_files WHERE idempotency_key = ? ORDER BY ordinal');
  for (const r of rows) files.set(r.idempotency_key, allRows<FileRow>(select, r.idempotency_key).map(toFile));
  return rows.map((r) => ({
    idempotencyKey: r.idempotency_key, channel: r.channel, envelope: JSON.parse(r.envelope_json) as unknown, state: r.state, attempts: r.attempts, nextAttemptAt: r.next_attempt_at,
    errorCode: r.error_code, itemId: r.item_id, createdAt: r.created_at, updatedAt: r.updated_at, completedAt: r.completed_at, files: files.get(r.idempotency_key) ?? [],
  }));
}

const isSha = (v: unknown): boolean => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);

/**
 * Writes a capture, its files and its first state in ONE transaction, so an acknowledged capture is never half there. Idempotent on the key: a key that is already queued (in any
 * state, including `saved-to-hub` until it is purged) returns `{ created: false }` and changes nothing, so a double click or a re-scanned file never queues twice.
 */
export function enqueueCapture(db: Db, input: { idempotencyKey: string; channel: string; envelope: unknown; files?: readonly CaptureFileInput[]; now: number }): EnqueueResult {
  const { idempotencyKey, channel, files = [] } = input;
  if (idempotencyKey.length < 8 || idempotencyKey.length > 128 || !(CAPTURE_CHANNELS as readonly string[]).includes(channel) || files.length > CAPTURE_FILES_MAX) return { ok: false, error: 'invalid' };
  for (const f of files) {
    if (f.path.length < 1 || f.path.length > 4096 || f.name.length < 1 || f.name.length > 1024 || f.mime.length < 3 || f.mime.length > 200 || !Number.isSafeInteger(f.size) || f.size < 0) return { ok: false, error: 'invalid' };
    if (f.sha256 !== undefined && f.sha256 !== null && !isSha(f.sha256)) return { ok: false, error: 'invalid' };
  }
  const json = JSON.stringify(input.envelope ?? null);
  if (typeof json !== 'string' || json === 'null') return { ok: false, error: 'invalid' };
  if (Buffer.byteLength(json, 'utf8') > CAPTURE_ENVELOPE_JSON_MAX_BYTES) return { ok: false, error: 'too-large' };
  return transaction(db, (): EnqueueResult => {
    if (getRow(db.prepare('SELECT 1 AS x FROM capture_queue WHERE idempotency_key = ?'), idempotencyKey) !== undefined) return { ok: true, created: false };
    const n = getRow<{ n: number }>(db.prepare("SELECT COUNT(*) AS n FROM capture_queue WHERE state <> 'saved-to-hub'"))?.n ?? 0;
    if (n >= CAPTURE_QUEUE_MAX_ROWS) return { ok: false, error: 'queue-full' };
    db.prepare('INSERT INTO capture_queue(idempotency_key, channel, envelope_json, state, created_at, updated_at) VALUES(?, ?, ?, \'locally-saved\', ?, ?)')
      .run(idempotencyKey, channel, json, input.now, input.now);
    const add = db.prepare('INSERT INTO capture_queue_files(idempotency_key, ordinal, path, name, mime, size, sha256) VALUES(?, ?, ?, ?, ?, ?, ?)');
    files.forEach((f, ordinal) => add.run(idempotencyKey, ordinal, f.path, f.name, f.mime, f.size, f.sha256 ?? null));
    return { ok: true, created: true };
  });
}

export function getCapture(db: Db, idempotencyKey: string): CaptureRow | null {
  const row = getRow<QueueRow>(db.prepare('SELECT * FROM capture_queue WHERE idempotency_key = ?'), idempotencyKey);
  return row === undefined ? null : hydrate(db, [row])[0];
}

/** Captures the runner may work on now: `locally-saved` or `pending-upload` whose `next_attempt_at` has come (none counts as now), oldest first. */
export function listPending(db: Db, now: number, limit = 50): CaptureRow[] {
  const rows = allRows<QueueRow>(
    db.prepare("SELECT * FROM capture_queue WHERE state IN ('locally-saved', 'pending-upload') AND (next_attempt_at IS NULL OR next_attempt_at <= ?) ORDER BY created_at, idempotency_key LIMIT ?"),
    now, Math.min(Math.max(1, limit), 500),
  );
  return hydrate(db, rows);
}

/** The window's list ("Waiting to upload" and its failures), newest first; completed captures only when asked for. */
export function listCaptures(db: Db, options: { states?: readonly SaveState[]; limit?: number } = {}): CaptureRow[] {
  const states = options.states ?? ['locally-saved', 'pending-upload', 'failed'];
  if (states.length === 0) return [];
  const rows = allRows<QueueRow>(
    db.prepare(`SELECT * FROM capture_queue WHERE state IN (${states.map(() => '?').join(', ')}) ORDER BY created_at DESC, idempotency_key LIMIT ?`),
    ...states, Math.min(Math.max(1, options.limit ?? 200), 1000),
  );
  return hydrate(db, rows);
}

/** Row counts per state (no content, no keys), safe for a badge or a status line. */
export function captureCounts(db: Db): Record<SaveState, number> & { nextAttemptAt: number | null } {
  const out: Record<SaveState, number> = { 'locally-saved': 0, 'pending-upload': 0, 'saved-to-hub': 0, failed: 0 };
  for (const r of allRows<{ state: SaveState; n: number }>(db.prepare('SELECT state, COUNT(*) AS n FROM capture_queue GROUP BY state'))) out[r.state] = r.n;
  const next = getRow<{ t: number | null }>(db.prepare("SELECT MIN(next_attempt_at) AS t FROM capture_queue WHERE state = 'pending-upload' AND next_attempt_at IS NOT NULL"))?.t ?? null;
  return { ...out, nextAttemptAt: next };
}

export type MarkStateResult = { ok: true } | { ok: false; error: 'unknown' | 'illegal-transition' };

const ALLOWED: Record<SaveState, readonly SaveState[]> = {
  'locally-saved': ['pending-upload', 'saved-to-hub', 'failed'],
  'pending-upload': ['pending-upload', 'saved-to-hub', 'failed'],
  'saved-to-hub': [],
  failed: [],
};

/**
 * Moves a capture along the PD-164 states. `saved-to-hub` records `itemId` and the completion time and clears the schedule and the error; `failed` records `errorCode` and clears the
 * schedule; `pending-upload` keeps `nextAttemptAt` (null means due now). A move the machine does not allow (a completed capture changing again, `failed` without the owner's retry) is refused.
 */
export function markState(db: Db, idempotencyKey: string, state: SaveState, options: { now: number; errorCode?: string | null; itemId?: string | null; nextAttemptAt?: number | null }): MarkStateResult {
  return transaction(db, (): MarkStateResult => {
    const row = getRow<{ state: SaveState }>(db.prepare('SELECT state FROM capture_queue WHERE idempotency_key = ?'), idempotencyKey);
    if (row === undefined) return { ok: false, error: 'unknown' };
    if (!ALLOWED[row.state].includes(state)) return { ok: false, error: 'illegal-transition' };
    if (state === 'saved-to-hub') {
      db.prepare("UPDATE capture_queue SET state = 'saved-to-hub', item_id = ?, error_code = NULL, next_attempt_at = NULL, updated_at = ?, completed_at = ? WHERE idempotency_key = ?")
        .run(options.itemId ?? null, options.now, options.now, idempotencyKey);
    } else if (state === 'failed') {
      db.prepare("UPDATE capture_queue SET state = 'failed', error_code = ?, next_attempt_at = NULL, updated_at = ? WHERE idempotency_key = ?").run(options.errorCode ?? null, options.now, idempotencyKey);
    } else {
      db.prepare('UPDATE capture_queue SET state = ?, error_code = ?, next_attempt_at = ?, updated_at = ? WHERE idempotency_key = ?')
        .run(state, options.errorCode ?? null, options.nextAttemptAt ?? null, options.now, idempotencyKey);
    }
    return { ok: true };
  });
}

export type AttemptFailureResult = { ok: true; state: 'pending-upload' | 'failed'; attempts: number; nextAttemptAt: number | null } | { ok: false; error: 'unknown' | 'illegal-transition' };

/**
 * One failed attempt: counts it and either schedules the next (`pending-upload` at `now` + the backoff for this attempt) or gives up (`failed`) when the cause is not retryable or
 * `maxAttempts` is reached. `jitter` is passed to `captureBackoffMs`.
 */
export function recordAttemptFailure(db: Db, idempotencyKey: string, options: { now: number; errorCode: string; retryable: boolean; maxAttempts?: number; jitter?: number }): AttemptFailureResult {
  return transaction(db, (): AttemptFailureResult => {
    const row = getRow<{ state: SaveState; attempts: number }>(db.prepare('SELECT state, attempts FROM capture_queue WHERE idempotency_key = ?'), idempotencyKey);
    if (row === undefined) return { ok: false, error: 'unknown' };
    if (row.state === 'saved-to-hub' || row.state === 'failed') return { ok: false, error: 'illegal-transition' };
    const attempts = row.attempts + 1;
    const giveUp = !options.retryable || attempts >= (options.maxAttempts ?? CAPTURE_MAX_ATTEMPTS);
    const next = giveUp ? null : options.now + captureBackoffMs(attempts, options.jitter);
    db.prepare('UPDATE capture_queue SET state = ?, attempts = ?, next_attempt_at = ?, error_code = ?, updated_at = ? WHERE idempotency_key = ?')
      .run(giveUp ? 'failed' : 'pending-upload', attempts, next, options.errorCode, options.now, idempotencyKey);
    return { ok: true, state: giveUp ? 'failed' : 'pending-upload', attempts, nextAttemptAt: next };
  });
}

/** The owner's Retry on a failed capture: back to `pending-upload`, due now, with a fresh attempt count; its failed files are staged again. */
export function retryFailed(db: Db, idempotencyKey: string, now: number): MarkStateResult {
  return transaction(db, (): MarkStateResult => {
    const row = getRow<{ state: SaveState }>(db.prepare('SELECT state FROM capture_queue WHERE idempotency_key = ?'), idempotencyKey);
    if (row === undefined) return { ok: false, error: 'unknown' };
    if (row.state !== 'failed') return { ok: false, error: 'illegal-transition' };
    db.prepare("UPDATE capture_queue SET state = 'pending-upload', attempts = 0, error_code = NULL, next_attempt_at = NULL, updated_at = ? WHERE idempotency_key = ?").run(now, idempotencyKey);
    db.prepare("UPDATE capture_queue_files SET state = 'staged' WHERE idempotency_key = ? AND state = 'failed'").run(idempotencyKey);
    return { ok: true };
  });
}

/** Records a file's progress: the upload that carries it and/or its state. Returns false for a file that is not there. */
export function markFile(db: Db, idempotencyKey: string, ordinal: number, change: { state?: CaptureFileState; uploadId?: string | null; sha256?: string }): boolean {
  if (change.sha256 !== undefined && !isSha(change.sha256)) return false;
  const sets: string[] = [];
  const params: Array<string | null> = [];
  if (change.state !== undefined) { sets.push('state = ?'); params.push(change.state); }
  if (change.uploadId !== undefined) { sets.push('upload_id = ?'); params.push(change.uploadId); }
  if (change.sha256 !== undefined) { sets.push('sha256 = ?'); params.push(change.sha256); }
  if (sets.length === 0) return false;
  const result = db.prepare(`UPDATE capture_queue_files SET ${sets.join(', ')} WHERE idempotency_key = ? AND ordinal = ?`).run(...params, idempotencyKey, ordinal);
  return Number(result.changes) > 0;
}

/** Deletes completed captures (and, by cascade, their file rows) older than `olderThanDays`; returns the staged paths the caller must remove from disk. Failed captures are never purged. */
export function purgeCompleted(db: Db, now: number, olderThanDays = CAPTURE_COMPLETED_KEEP_DAYS): { deleted: number; stagedPaths: string[] } {
  const cutoff = now - Math.max(0, olderThanDays) * DAY_MS;
  return transaction(db, () => {
    const keys = allRows<{ idempotency_key: string }>(db.prepare("SELECT idempotency_key FROM capture_queue WHERE state = 'saved-to-hub' AND completed_at IS NOT NULL AND completed_at < ?"), cutoff).map((r) => r.idempotency_key);
    const paths: string[] = [];
    const files = db.prepare('SELECT path FROM capture_queue_files WHERE idempotency_key = ?');
    const del = db.prepare('DELETE FROM capture_queue WHERE idempotency_key = ?');
    for (const key of keys) {
      for (const f of allRows<{ path: string }>(files, key)) paths.push(f.path);
      del.run(key);
    }
    return { deleted: keys.length, stagedPaths: paths };
  });
}

/**
 * Startup recovery (Milestone 901): a file that was `uploading` when the Agent stopped goes back to `staged` (its `upload_id` is kept, so the next attempt resumes the Hub's session
 * instead of starting over). Returns how many files were reset.
 */
export function resetInterruptedFiles(db: Db): number {
  return Number(db.prepare("UPDATE capture_queue_files SET state = 'staged' WHERE state = 'uploading'").run().changes);
}

/** Deletes ONE capture (any state) and, by cascade, its file rows; returns the staged paths the caller must remove from disk, or null when there is no such capture. */
export function deleteCapture(db: Db, idempotencyKey: string): string[] | null {
  return transaction(db, () => {
    if (getRow(db.prepare('SELECT 1 AS x FROM capture_queue WHERE idempotency_key = ?'), idempotencyKey) === undefined) return null;
    const paths = allRows<{ path: string }>(db.prepare('SELECT path FROM capture_queue_files WHERE idempotency_key = ?'), idempotencyKey).map((r) => r.path);
    db.prepare('DELETE FROM capture_queue WHERE idempotency_key = ?').run(idempotencyKey);
    return paths;
  });
}

/** Every key in the queue, whatever its state: the orphan sweep compares the staging folders with this. */
export function allCaptureKeys(db: Db): string[] {
  return allRows<{ idempotency_key: string }>(db.prepare('SELECT idempotency_key FROM capture_queue')).map((r) => r.idempotency_key);
}

// ---- Watch journal (PD-194) ---------------------------------------------------------------------------------------------------------------------

export type WatchOutcome = WatchJournalOutcome;
export const WATCH_OUTCOMES: readonly WatchOutcome[] = WATCH_JOURNAL_OUTCOMES;
const WATCH_REASONS: readonly string[] = WATCH_JOURNAL_REASONS;

export interface WatchJournalEntry {
  deviceId: string;
  folderId: string;
  path: string;
  size: number;
  mtimeMs: number;
  contentHash: string | null;
  outcome: WatchOutcome;
  /** A closed code for `skipped` and `failed` (migration 0008), else null. */
  reason: WatchJournalReason | null;
  capturedKey: string | null;
  seenAt: number;
}

interface WatchRow { device_id: string; folder_id: string; path: string; size: number; mtime_ms: number; content_hash: string | null; outcome: WatchOutcome; reason: string | null; captured_key: string | null; seen_at: number }
const toEntry = (r: WatchRow): WatchJournalEntry => ({
  deviceId: r.device_id, folderId: r.folder_id, path: r.path, size: r.size, mtimeMs: r.mtime_ms, contentHash: r.content_hash, outcome: r.outcome, reason: r.reason as WatchJournalReason | null,
  capturedKey: r.captured_key, seenAt: r.seen_at,
});

/** The last observation of a file; one row per (device, folder, path), so a later one replaces it. Returns false for a malformed entry. */
export function recordWatchObservation(db: Db, entry: WatchJournalEntry): boolean {
  if (!WATCH_OUTCOMES.includes(entry.outcome) || !Number.isSafeInteger(entry.size) || entry.size < 0 || !Number.isFinite(entry.mtimeMs) || !Number.isFinite(entry.seenAt)) return false;
  if (entry.contentHash !== null && !isSha(entry.contentHash)) return false;
  if (entry.deviceId.length < 1 || entry.deviceId.length > 64 || entry.folderId.length < 1 || entry.folderId.length > 128 || entry.path.length < 1 || entry.path.length > 4096) return false;
  if (entry.capturedKey !== null && (entry.capturedKey.length < 8 || entry.capturedKey.length > 128)) return false;
  if (entry.reason !== null && !WATCH_REASONS.includes(entry.reason)) return false;
  db.prepare(
    `INSERT INTO watch_journal(device_id, folder_id, path, size, mtime_ms, content_hash, outcome, reason, captured_key, seen_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(device_id, folder_id, path) DO UPDATE SET size = excluded.size, mtime_ms = excluded.mtime_ms, content_hash = excluded.content_hash, outcome = excluded.outcome,
       reason = excluded.reason, captured_key = COALESCE(excluded.captured_key, watch_journal.captured_key), seen_at = excluded.seen_at`,
  ).run(entry.deviceId, entry.folderId, entry.path, entry.size, Math.trunc(entry.mtimeMs), entry.contentHash, entry.outcome, entry.reason, entry.capturedKey, Math.trunc(entry.seenAt));
  return true;
}

/** Records many observations in ONE transaction (a scan batch); returns how many were valid. A malformed entry is skipped, not fatal. */
export function recordWatchObservations(db: Db, entries: readonly WatchJournalEntry[]): number {
  return transaction(db, () => {
    let n = 0;
    for (const entry of entries) if (recordWatchObservation(db, entry)) n += 1;
    return n;
  });
}

/** The journal rows that exist for these paths of a folder (at most 500 per call; a path with no row is simply absent). */
export function lookupWatchEntries(db: Db, deviceId: string, folderId: string, paths: readonly string[]): WatchJournalEntry[] {
  const out: WatchJournalEntry[] = [];
  const select = db.prepare('SELECT * FROM watch_journal WHERE device_id = ? AND folder_id = ? AND path = ?');
  for (const path of paths.slice(0, 500)) {
    const row = getRow<WatchRow>(select, deviceId, folderId, path);
    if (row !== undefined) out.push(toEntry(row));
  }
  return out;
}

/** One page of a folder's journal in path order, after `after` (exclusive). `next` is the last path when a further page may exist. */
export function pageWatchEntries(db: Db, deviceId: string, folderId: string, after: string | null, limit: number): { entries: WatchJournalEntry[]; next: string | null } {
  const size = Math.min(Math.max(1, Math.floor(limit)), 500);
  const rows = after === null
    ? allRows<WatchRow>(db.prepare('SELECT * FROM watch_journal WHERE device_id = ? AND folder_id = ? ORDER BY path LIMIT ?'), deviceId, folderId, size)
    : allRows<WatchRow>(db.prepare('SELECT * FROM watch_journal WHERE device_id = ? AND folder_id = ? AND path > ? ORDER BY path LIMIT ?'), deviceId, folderId, after, size);
  const entries = rows.map(toEntry);
  return { entries, next: entries.length === size ? entries[entries.length - 1].path : null };
}

/** Rows per outcome and the newest observation time of a folder (counts only: no path, no hash). */
export function watchCounts(db: Db, deviceId: string, folderId: string): { byOutcome: Record<WatchOutcome, number>; lastSeenAt: number | null } {
  const byOutcome = Object.fromEntries(WATCH_OUTCOMES.map((o) => [o, 0])) as Record<WatchOutcome, number>;
  for (const r of allRows<{ outcome: WatchOutcome; n: number }>(db.prepare('SELECT outcome, COUNT(*) AS n FROM watch_journal WHERE device_id = ? AND folder_id = ? GROUP BY outcome'), deviceId, folderId)) byOutcome[r.outcome] = r.n;
  const last = getRow<{ t: number | null }>(db.prepare('SELECT MAX(seen_at) AS t FROM watch_journal WHERE device_id = ? AND folder_id = ?'), deviceId, folderId)?.t ?? null;
  return { byOutcome, lastSeenAt: last };
}

export function getWatchEntry(db: Db, deviceId: string, folderId: string, path: string): WatchJournalEntry | null {
  const row = getRow<WatchRow>(db.prepare('SELECT * FROM watch_journal WHERE device_id = ? AND folder_id = ? AND path = ?'), deviceId, folderId, path);
  return row === undefined ? null : toEntry(row);
}

/** Every journaled file of a folder, by path: the catch-up scan compares the folder with this. */
export function listWatchEntries(db: Db, deviceId: string, folderId: string): WatchJournalEntry[] {
  return allRows<WatchRow>(db.prepare('SELECT * FROM watch_journal WHERE device_id = ? AND folder_id = ? ORDER BY path'), deviceId, folderId).map(toEntry);
}

/** Forgets one file (it was deleted at the source) or a whole folder (it was removed from the watch list); captured items are untouched. Returns the rows removed. */
export function forgetWatch(db: Db, deviceId: string, folderId: string, path?: string): number {
  const result = path === undefined
    ? db.prepare('DELETE FROM watch_journal WHERE device_id = ? AND folder_id = ?').run(deviceId, folderId)
    : db.prepare('DELETE FROM watch_journal WHERE device_id = ? AND folder_id = ? AND path = ?').run(deviceId, folderId, path);
  return Number(result.changes);
}
