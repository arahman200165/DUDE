import type { Migration } from './index.js';

/**
 * The Markdown mirror journal (32-SS3, Milestone 919 part B, PD-195). `mirror_journal` keeps, for every item written to a granted folder, the relative path it was last written to, the
 * SHA-256 of the exact text desktop main wrote there (echo suppression and the "edited outside?" check), the raw front matter written beside it, when, and a closed state with a closed
 * reason code; a conflict-safe sibling is recorded by path and hash. It never holds file text. `mirror_cursor` keeps the initial-sync cursor per grant. The index serves the case-insensitive
 * path lookup of the incoming side. Both tables are `local-only` (never synced, never in diagnostics or a backup), per device, and cleared by Clear data and Reset this device. Additive for
 * readers: minReaderVersion stays 1 because an older build never reads these tables. Never edit once shipped.
 */
export const migration0009: Migration = {
  version: 9,
  name: 'mirror-journal',
  minReaderVersion: 1,
  sql: `
CREATE TABLE mirror_journal (
  device_id TEXT NOT NULL CHECK (length(device_id) BETWEEN 1 AND 64),
  grant_id TEXT NOT NULL CHECK (length(grant_id) BETWEEN 1 AND 128),
  item_id TEXT NOT NULL CHECK (length(item_id) BETWEEN 1 AND 64),
  path TEXT NOT NULL CHECK (length(path) BETWEEN 1 AND 4096),
  text_hash TEXT NOT NULL CHECK (length(text_hash) = 64),
  front_matter TEXT CHECK (front_matter IS NULL OR length(front_matter) <= 65536),
  written_at INTEGER NOT NULL CHECK (written_at >= 0),
  state TEXT NOT NULL CHECK (state IN ('written', 'needs-attention', 'recycled', 'released')),
  reason TEXT CHECK (reason IS NULL OR reason IN ('edited-outside', 'path-occupied', 'file-missing', 'attachment-unavailable', 'attachment-failed', 'recycle-unavailable', 'move-blocked')),
  conflict_path TEXT CHECK (conflict_path IS NULL OR length(conflict_path) BETWEEN 1 AND 4096),
  conflict_hash TEXT CHECK (conflict_hash IS NULL OR length(conflict_hash) = 64),
  PRIMARY KEY (device_id, grant_id, item_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX mirror_journal_path ON mirror_journal(device_id, grant_id, path COLLATE NOCASE);
CREATE TABLE mirror_cursor (
  device_id TEXT NOT NULL CHECK (length(device_id) BETWEEN 1 AND 64),
  grant_id TEXT NOT NULL CHECK (length(grant_id) BETWEEN 1 AND 128),
  cursor TEXT CHECK (cursor IS NULL OR length(cursor) BETWEEN 1 AND 64),
  done INTEGER NOT NULL CHECK (done IN (0, 1)),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
  PRIMARY KEY (device_id, grant_id)
) STRICT, WITHOUT ROWID;
`,
};
