import type { Migration } from './index.js';

/**
 * The watch journal grows two things for watched-folder capture (32-SS3, Milestone 910, PD-194): the outcome `gone` (a journaled file that is no longer on disk; it is only recorded, never
 * captured and never deleted anywhere) and a closed `reason` code for `skipped` and `failed` rows (`size-limit`, `link`, `locked`, ... shown to the owner as fixed sentences, never a message
 * or a path). SQLite cannot change a CHECK in place, so the table is rebuilt: the old rows are copied unchanged (their `reason` is null). Additive for readers: minReaderVersion stays 1 because an
 * older build never reads this table (only the capture engine of this build does). `local-only`, like the table it replaces. Never edit once shipped.
 */
export const migration0008: Migration = {
  version: 8,
  name: 'watch-journal-v2',
  minReaderVersion: 1,
  sql: `
ALTER TABLE watch_journal RENAME TO watch_journal_v1;
CREATE TABLE watch_journal (
  device_id TEXT NOT NULL CHECK (length(device_id) BETWEEN 1 AND 64),
  folder_id TEXT NOT NULL CHECK (length(folder_id) BETWEEN 1 AND 128),
  path TEXT NOT NULL CHECK (length(path) BETWEEN 1 AND 4096),
  size INTEGER NOT NULL CHECK (size >= 0),
  mtime_ms INTEGER NOT NULL,
  content_hash TEXT CHECK (content_hash IS NULL OR length(content_hash) = 64),
  outcome TEXT NOT NULL CHECK (outcome IN ('baseline', 'captured', 'new-version', 'unchanged', 'skipped', 'failed', 'gone')),
  reason TEXT CHECK (reason IS NULL OR length(reason) <= 32),
  captured_key TEXT CHECK (captured_key IS NULL OR length(captured_key) BETWEEN 8 AND 128),
  seen_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, folder_id, path)
) STRICT, WITHOUT ROWID;
INSERT INTO watch_journal(device_id, folder_id, path, size, mtime_ms, content_hash, outcome, reason, captured_key, seen_at)
  SELECT device_id, folder_id, path, size, mtime_ms, content_hash, outcome, NULL, captured_key, seen_at FROM watch_journal_v1;
DROP TABLE watch_journal_v1;
`,
};
