import type { Migration } from './index.js';

/**
 * The desktop capture queue and the watch journal (32-SS3, Milestone 898, PD-184, PD-194). Additive, so minReaderVersion stays 1: an older build ignores the new tables.
 * They live in the device state store, NOT in `savesphere-replica.db`, because a capture must survive the replica being switched off or wiped (the queue is written before any
 * network call, PD-184 "Local queue first") and the replica is a rebuildable mirror of the Hub.
 *
 * `capture_queue`: one row per capture, keyed by its idempotency key (a client UUIDv7 kept across retries, or the SHA-256 of `channel:sourceId` for a watched file), so a second
 * enqueue of the same key is a no-op. `envelope_json` is the `CaptureEnvelope` exactly as it will be posted (text up to 256 KiB, so the Hub builds the document, PD-184); it is the
 * user's captured content: the table is `local-only` (never synced, never in diagnostics, wiped by Clear data and Reset this device, like `history_entries`), and the device store
 * does not encrypt content (only `secret_values` is encrypted). `state` is the PD-164 vocabulary: `locally-saved` (written, nothing sent) -> `pending-upload` (the runner owns it, or it
 * waits for `next_attempt_at` after a failed attempt) -> `saved-to-hub` (the Hub answered 2xx; `item_id` is its answer) or `failed` (a non-retryable refusal, or the attempts ran out; only
 * the owner's Retry leaves it). `error_code` is one closed code, never a message, a URL or a path. Times are epoch milliseconds.
 *
 * `capture_queue_files`: the files of a capture, staged on disk by the runner before the row is acknowledged (`path` is the staged copy, never the watched source). `upload_id` is the
 * resumable upload that carries it once started; `state` is `staged`, `uploading`, `uploaded` or `failed`. The rows go with their capture.
 *
 * `watch_journal`: what the watched-folder engine last saw for each file (PD-194): the catch-up scan compares size, mtime and content hash with it so a change made while DUDE-DevTools was
 * closed becomes a capture exactly once, and `captured_key` names the capture it made. One row per (device, folder, path). `outcome` is `baseline` (existing file seen when the folder
 * was added and not imported), `captured`, `new-version` (a changed file captured again), `unchanged`, `skipped` (glob, size limit) or `failed`. The paths are the owner's: `local-only`.
 * Never edit once shipped.
 */
export const migration0007: Migration = {
  version: 7,
  name: 'capture-queue',
  minReaderVersion: 1,
  sql: `
CREATE TABLE capture_queue (
  idempotency_key TEXT PRIMARY KEY CHECK (length(idempotency_key) BETWEEN 8 AND 128),
  channel TEXT NOT NULL CHECK (length(channel) BETWEEN 1 AND 32),
  envelope_json TEXT NOT NULL CHECK (json_valid(envelope_json)),
  state TEXT NOT NULL DEFAULT 'locally-saved' CHECK (state IN ('locally-saved', 'pending-upload', 'saved-to-hub', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at INTEGER,
  error_code TEXT CHECK (error_code IS NULL OR length(error_code) <= 64),
  item_id TEXT CHECK (item_id IS NULL OR length(item_id) <= 64),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER
) STRICT;
CREATE INDEX capture_queue_due ON capture_queue (state, next_attempt_at, created_at);
CREATE INDEX capture_queue_completed ON capture_queue (completed_at) WHERE completed_at IS NOT NULL;
CREATE TABLE capture_queue_files (
  idempotency_key TEXT NOT NULL REFERENCES capture_queue(idempotency_key) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  path TEXT NOT NULL CHECK (length(path) BETWEEN 1 AND 4096),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 1024),
  mime TEXT NOT NULL CHECK (length(mime) BETWEEN 3 AND 200),
  size INTEGER NOT NULL CHECK (size >= 0),
  sha256 TEXT CHECK (sha256 IS NULL OR length(sha256) = 64),
  upload_id TEXT CHECK (upload_id IS NULL OR length(upload_id) <= 128),
  state TEXT NOT NULL DEFAULT 'staged' CHECK (state IN ('staged', 'uploading', 'uploaded', 'failed')),
  PRIMARY KEY (idempotency_key, ordinal)
) STRICT, WITHOUT ROWID;
CREATE TABLE watch_journal (
  device_id TEXT NOT NULL CHECK (length(device_id) BETWEEN 1 AND 64),
  folder_id TEXT NOT NULL CHECK (length(folder_id) BETWEEN 1 AND 128),
  path TEXT NOT NULL CHECK (length(path) BETWEEN 1 AND 4096),
  size INTEGER NOT NULL CHECK (size >= 0),
  mtime_ms INTEGER NOT NULL,
  content_hash TEXT CHECK (content_hash IS NULL OR length(content_hash) = 64),
  outcome TEXT NOT NULL CHECK (outcome IN ('baseline', 'captured', 'new-version', 'unchanged', 'skipped', 'failed')),
  captured_key TEXT CHECK (captured_key IS NULL OR length(captured_key) BETWEEN 8 AND 128),
  seen_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, folder_id, path)
) STRICT, WITHOUT ROWID;
`,
};
