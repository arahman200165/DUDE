import type { Migration } from '@dude-devtools/sqlite-store';

/**
 * SaveSphere content store schema v15 (32-SS3, Milestone 893, PD-182, PD-183, PD-185): the `items` table is REBUILT to add the `bookmark` type and the inbox and source
 * columns. SQLite cannot widen a CHECK in place, so this is the documented rebuild (create `items_new`, copy every row, drop `items`, rename). Nothing else changes shape.
 *
 * Foreign keys: nine tables reference `items(id)` (`collection_members`, `item_tags`, `links`, `doc_state`, `doc_updates`, `doc_snapshots`, `doc_blocks`, `attachments`,
 * `item_revisions`) and `items.conflict_of` references itself. With enforcement on, the implicit `DELETE` of `DROP TABLE items` would cascade into all of them, so this
 * migration sets `foreignKeysOff` (the runner switches `PRAGMA foreign_keys` off before the transaction, runs `PRAGMA foreign_key_check` inside it and restores it). The
 * children keep their `REFERENCES items(id)` text and resolve to the new table by name. Every row is copied WITH its `rowid`, so `items_fts` (external content keyed by the
 * implicit rowid, migration 0010) stays valid; the index is rebuilt anyway at the end, which is cheap and makes the migration independent of that rule. The seven indexes and the
 * six triggers on `items` die with the old table and are recreated here unchanged, except that the three `items_fts` triggers now accept `bookmark` as well (a bookmark's title is
 * searchable; the vault types are still never indexed and still cannot be written into `items`).
 *
 * New columns, all NULL for an existing item except the backfill below:
 * - `inbox_at` (PD-183): set means untriaged. A last-writer-wins metadata field carried by the feed. `inbox_reason` is one of `capture`, `duplicate`, `needs-review`,
 *   `import-report` (a CHECK, because the set is closed in `@dude-devtools/savesphere` `INBOX_REASONS`) and may only be set while `inbox_at` is.
 * - `snoozed_until`: an ISO-8601 UTC instant; the inbox list applies it when listing, so no job clears it.
 * - `source_meta` (PD-182): importer and channel fields as a JSON text (front-matter keys, message ids, the chat name) until 32-SS5 makes properties a feature. Valid JSON is
 *   enforced here; its size and shape are the writer's rules.
 *
 * Backfill: an existing live item that is flagged `needs_review` (a conflict copy or a deleted edit, PD-159) enters the inbox with reason `needs-review` and `inbox_at` =
 * its `updated_at`, because PD-183 replaces PD-160's list with the inbox. No `change_feed` row is written and no revision is bumped (a migration writes no operation), so a replica
 * learns the value from its next item update; the flag itself is unchanged. Indexes: the inbox list (`inbox_at` newest first, live items only) and the snooze filter.
 * Never edit once shipped.
 */
export const saveSphereMigration0015: Migration = {
  version: 15,
  name: 'capture-items',
  minReaderVersion: 15,
  foreignKeysOff: true,
  sql: `
CREATE TABLE items_new (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('note', 'file', 'bookmark')),
  title TEXT NOT NULL DEFAULT '',
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  needs_review INTEGER NOT NULL DEFAULT 0 CHECK (needs_review IN (0, 1)),
  purge_eligible INTEGER NOT NULL DEFAULT 0 CHECK (purge_eligible IN (0, 1)),
  deleted_edit INTEGER NOT NULL DEFAULT 0 CHECK (deleted_edit IN (0, 1)),
  trashed_at TEXT,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  created_by_device TEXT,
  conflict_of TEXT REFERENCES items(id) ON DELETE SET NULL,
  inbox_at TEXT,
  inbox_reason TEXT CHECK (inbox_reason IS NULL OR inbox_reason IN ('capture', 'duplicate', 'needs-review', 'import-report')),
  snoozed_until TEXT,
  source_meta TEXT CHECK (source_meta IS NULL OR json_valid(source_meta)),
  CHECK (conflict_of IS NULL OR conflict_of <> id),
  CHECK (purge_eligible = 0 OR trashed_at IS NOT NULL),
  CHECK (inbox_reason IS NULL OR inbox_at IS NOT NULL)
) STRICT;
INSERT INTO items_new(rowid, id, type, title, pinned, archived, needs_review, purge_eligible, deleted_edit, trashed_at, revision, created_at, updated_at, created_by_device, conflict_of, inbox_at, inbox_reason)
  SELECT rowid, id, type, title, pinned, archived, needs_review, purge_eligible, deleted_edit, trashed_at, revision, created_at, updated_at, created_by_device, conflict_of,
    CASE WHEN needs_review = 1 AND trashed_at IS NULL THEN updated_at END,
    CASE WHEN needs_review = 1 AND trashed_at IS NULL THEN 'needs-review' END
  FROM items ORDER BY rowid;
DROP TABLE items;
ALTER TABLE items_new RENAME TO items;
CREATE INDEX idx_items_active ON items(updated_at DESC, id) WHERE trashed_at IS NULL AND archived = 0;
CREATE INDEX idx_items_pinned ON items(updated_at DESC, id) WHERE pinned = 1 AND trashed_at IS NULL;
CREATE INDEX idx_items_archived ON items(updated_at DESC, id) WHERE archived = 1 AND trashed_at IS NULL;
CREATE INDEX idx_items_trashed ON items(trashed_at, id) WHERE trashed_at IS NOT NULL;
CREATE INDEX idx_items_purge_eligible ON items(trashed_at, id) WHERE purge_eligible = 1;
CREATE INDEX idx_items_needs_review ON items(updated_at DESC, id) WHERE needs_review = 1 AND trashed_at IS NULL;
CREATE INDEX idx_items_conflict_of ON items(conflict_of) WHERE conflict_of IS NOT NULL;
CREATE INDEX idx_items_inbox ON items(inbox_at DESC, id) WHERE inbox_at IS NOT NULL AND trashed_at IS NULL;
CREATE INDEX idx_items_snoozed ON items(snoozed_until, id) WHERE snoozed_until IS NOT NULL;
CREATE TRIGGER items_fts_ai AFTER INSERT ON items WHEN new.type IN ('note', 'file', 'bookmark') BEGIN
  INSERT INTO items_fts(rowid, title) VALUES (new.rowid, new.title);
END;
CREATE TRIGGER items_fts_ad AFTER DELETE ON items WHEN old.type IN ('note', 'file', 'bookmark') BEGIN
  INSERT INTO items_fts(items_fts, rowid, title) VALUES ('delete', old.rowid, old.title);
END;
CREATE TRIGGER items_fts_au AFTER UPDATE OF title ON items WHEN new.type IN ('note', 'file', 'bookmark') BEGIN
  INSERT INTO items_fts(items_fts, rowid, title) VALUES ('delete', old.rowid, old.title);
  INSERT INTO items_fts(rowid, title) VALUES (new.rowid, new.title);
END;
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
INSERT INTO items_fts(items_fts) VALUES ('rebuild');
`,
};
