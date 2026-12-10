import type { Migration } from '@dude-devtools/sqlite-store';

/**
 * SaveSphere content store schema v11 (32-SS2, Milestone 873, PD-165, PD-166, PD-170): version history and the Hub's first owner settings. Both tables
 * are kept content (`SAVESPHERE_KEPT_TABLES`): a restored Hub keeps its history and its owner's choices.
 *
 * `item_revisions`: one row per metadata revision of an item (title, pin, archive and trash state as of that revision), so "a metadata revision is a
 * version like a document snapshot" (PD-165) without every writer knowing about it: two TRIGGERS on `items` record the row (`AFTER INSERT` for revision
 * 1, `AFTER UPDATE OF revision` for each later one), so the items service, the memberships path, the purge marker and a replica's metadata operation all
 * produce versions the same way, in the writer's own transaction. Tags and collection membership are NOT copied (they are add-wins sets written after the
 * bump, and a restore of a version never rewrites them); `created_at` is the `updated_at` the revision wrote. The migration backfills one row (the current
 * revision) for every existing item, so a version list is never empty. The rows cascade from `items` (a purge removes the history with the item) and are
 * thinned by `savesphere.history-thin` like idle snapshots (the `metadata` kind of `@dude-devtools/savesphere`).
 *
 * `settings`: owner-adjustable Hub settings as `key` and JSON `value`. `history.tiers` is `{ keepAllDays, dailyUntilDays }` (PD-165); the service enforces the
 * floors in `TIER_LIMITS` so history cannot be turned off, and a missing row means the defaults (90 days, one year). Later settings (the budgets of PD-174, the
 * derived-data choices of later phases) are further keys in this table, never new columns. The row is the owner's, not a replica's: it is `environment` data
 * that rides along in a backup.
 * Never edit once shipped.
 */
export const saveSphereMigration0011: Migration = {
  version: 11,
  name: 'history',
  minReaderVersion: 11,
  sql: `
CREATE TABLE item_revisions (
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  title TEXT NOT NULL,
  pinned INTEGER NOT NULL CHECK (pinned IN (0, 1)),
  archived INTEGER NOT NULL CHECK (archived IN (0, 1)),
  trashed INTEGER NOT NULL CHECK (trashed IN (0, 1)),
  created_at TEXT NOT NULL,
  PRIMARY KEY (item_id, revision)
) STRICT, WITHOUT ROWID;
CREATE INDEX idx_item_revisions_created ON item_revisions(item_id, created_at DESC);
CREATE INDEX idx_item_revisions_thin ON item_revisions(created_at);
CREATE TRIGGER item_revisions_ai AFTER INSERT ON items BEGIN
  INSERT OR REPLACE INTO item_revisions(item_id, revision, title, pinned, archived, trashed, created_at)
  VALUES (new.id, new.revision, new.title, new.pinned, new.archived, new.trashed_at IS NOT NULL, new.updated_at);
END;
CREATE TRIGGER item_revisions_au AFTER UPDATE OF revision ON items WHEN new.revision <> old.revision BEGIN
  INSERT OR REPLACE INTO item_revisions(item_id, revision, title, pinned, archived, trashed, created_at)
  VALUES (new.id, new.revision, new.title, new.pinned, new.archived, new.trashed_at IS NOT NULL, new.updated_at);
END;
CREATE TRIGGER item_revisions_fields AFTER UPDATE OF title, pinned, archived, trashed_at ON items BEGIN
  UPDATE item_revisions SET title = new.title, pinned = new.pinned, archived = new.archived, trashed = new.trashed_at IS NOT NULL
    WHERE item_id = new.id AND revision = new.revision;
END;
INSERT INTO item_revisions(item_id, revision, title, pinned, archived, trashed, created_at)
  SELECT id, revision, title, pinned, archived, trashed_at IS NOT NULL, updated_at FROM items;
CREATE TABLE settings (
  key TEXT PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 64),
  value TEXT NOT NULL CHECK (json_valid(value)),
  updated_at TEXT NOT NULL
) STRICT, WITHOUT ROWID;
`,
};
