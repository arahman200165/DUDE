import type { Migration } from '@dude-devtools/sqlite-store';

/**
 * SaveSphere content store schema v23 (32-SS3, Milestone 910, PD-185, PD-194): the version map of a watched-folder capture. Timestamps are ISO-8601 UTC TEXT written by the Hub. The table is kept content
 * (`SAVESPHERE_KEPT_TABLES`, like `capture_receipts`) and is in neither the change feed nor the full-text index.
 *
 * `capture_versions`: one row per watched file. `version_key` is the SHA-256 hex the desktop derives from the device id and the normalized absolute path (the envelope's `versionKey`); the path itself never
 * reaches the Hub. `item_id` is the live note or file item that file currently feeds: a later capture with the same key becomes a new version of that item (a note's document gets a forward edit; a
 * file's different bytes become its new original and the earlier one stays as an attachment) instead of a new item. The row cascades from `items` (a purged item forgets it, so the next capture of the
 * file starts a new item); a trashed item keeps its row, and the service replaces the mapping when the next capture finds the item trashed or of another kind. Never edit once shipped.
 */
export const saveSphereMigration0023: Migration = {
  version: 23,
  name: 'capture-versions',
  minReaderVersion: 23,
  sql: `
CREATE TABLE capture_versions (
  version_key TEXT PRIMARY KEY CHECK (length(version_key) = 64),
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL
) STRICT, WITHOUT ROWID;
`,
};
