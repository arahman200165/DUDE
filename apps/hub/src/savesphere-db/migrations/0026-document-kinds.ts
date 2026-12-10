import type { Migration } from '@dude-devtools/sqlite-store';

/**
 * SaveSphere content store schema v26 (32-SS4, Milestone 967, PD-218): document kinds and `doc_id`, and the `canvas` item type, in ONE rebuild of the tables involved. SQLite cannot widen a CHECK or
 * change a primary key in place, so this is the documented rebuild of migration 0015 (create `<table>_new`, copy every row, drop, rename), run with `foreignKeysOff` (the runner switches
 * `PRAGMA foreign_keys` off before the transaction, runs `PRAGMA foreign_key_check` inside it and restores it). Nothing is deleted and no row changes meaning.
 *
 * `items`: the type CHECK gains `canvas` (the closed item-type enum, PD-156 and PD-218; the type stays out of the New menus until Track D). Every row is copied WITH its `rowid`, so `items_fts` (external
 * content keyed by the implicit rowid, migration 0010) stays valid; the index is rebuilt anyway at the end. The ten indexes and six triggers die with the old table and are recreated unchanged,
 * except that the three `items_fts` triggers now also index the title of a `canvas`. The vault types are still never indexed and still cannot be written into `items`. The children keep their
 * `REFERENCES items(id)` text and resolve to the new table by name.
 *
 * `doc_state` (the "docs" table of the plan): a document now has its own identity. `doc_id` is the primary key, `item_id` the owning item (cascade) and `kind` the closed set `note-body`,
 * `canvas`, `pdf-annotations`. An existing row becomes a `note-body` whose `doc_id` is `'note-body:' || item_id` (`noteBodyDocId` in `@dude-devtools/savesphere` is the one TypeScript statement of
 * the rule, pinned to this SQL by the migration spec), so no client rewrites an ID. A partial UNIQUE index keeps one `note-body` and one `canvas` per item; an item may have several
 * `pdf-annotations` documents (one per attachment and source SHA-256, migration 0027 maps them). All columns after `kind` are those of migration 0008, unchanged.
 *
 * `doc_updates` and `doc_snapshots` key on `doc_id` (`doc_updates` primary key `(doc_id, seq)`: the log is numbered per document). Both keep `item_id`, denormalized and cascading, so a purge
 * of an item and the byte accounting of the purge and export services still reach every document of it. `doc_snapshots.id` stays globally unique and `idx_doc_snapshots_item` stays for
 * the idle-clock; a new `(doc_id, created_at DESC, id)` index serves the per-document history list.
 *
 * `doc_blocks` (the passages and their FTS table) is NOT rebuilt: it stays keyed `(item_id, ordinal)`. Only `note-body` documents materialize passages today; the closed passage kinds `ink`, `ocr`
 * and `annotation` of PD-232 arrive with their writers, which will take their own ordinal bands the way derived passages already do.
 * Never edit once shipped.
 */
export const saveSphereMigration0026: Migration = {
  version: 26,
  name: 'document-kinds',
  minReaderVersion: 26,
  foreignKeysOff: true,
  sql: `
CREATE TABLE items_new (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('note', 'file', 'bookmark', 'canvas')),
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
INSERT INTO items_new(rowid, id, type, title, pinned, archived, needs_review, purge_eligible, deleted_edit, trashed_at, revision, created_at, updated_at, created_by_device, conflict_of, inbox_at, inbox_reason, snoozed_until, source_meta)
  SELECT rowid, id, type, title, pinned, archived, needs_review, purge_eligible, deleted_edit, trashed_at, revision, created_at, updated_at, created_by_device, conflict_of, inbox_at, inbox_reason, snoozed_until, source_meta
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
CREATE INDEX idx_items_inbox_all ON items(inbox_at DESC, id) WHERE inbox_at IS NOT NULL;
CREATE INDEX idx_items_snoozed ON items(snoozed_until, id) WHERE snoozed_until IS NOT NULL;
CREATE TRIGGER items_fts_ai AFTER INSERT ON items WHEN new.type IN ('note', 'file', 'bookmark', 'canvas') BEGIN
  INSERT INTO items_fts(rowid, title) VALUES (new.rowid, new.title);
END;
CREATE TRIGGER items_fts_ad AFTER DELETE ON items WHEN old.type IN ('note', 'file', 'bookmark', 'canvas') BEGIN
  INSERT INTO items_fts(items_fts, rowid, title) VALUES ('delete', old.rowid, old.title);
END;
CREATE TRIGGER items_fts_au AFTER UPDATE OF title ON items WHEN new.type IN ('note', 'file', 'bookmark', 'canvas') BEGIN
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
CREATE TABLE doc_state_new (
  doc_id TEXT PRIMARY KEY CHECK (length(doc_id) BETWEEN 1 AND 160),
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'note-body' CHECK (kind IN ('note-body', 'canvas', 'pdf-annotations')),
  state BLOB NOT NULL,
  state_bytes INTEGER NOT NULL CHECK (state_bytes >= 0),
  last_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
  last_edit_at TEXT,
  snapshotted_seq INTEGER NOT NULL DEFAULT 0 CHECK (snapshotted_seq >= 0),
  materialized_seq INTEGER NOT NULL DEFAULT 0 CHECK (materialized_seq >= 0),
  updated_at TEXT NOT NULL
) STRICT;
INSERT INTO doc_state_new(rowid, doc_id, item_id, kind, state, state_bytes, last_seq, last_edit_at, snapshotted_seq, materialized_seq, updated_at)
  SELECT rowid, 'note-body:' || item_id, item_id, 'note-body', state, state_bytes, last_seq, last_edit_at, snapshotted_seq, materialized_seq, updated_at FROM doc_state ORDER BY rowid;
DROP TABLE doc_state;
ALTER TABLE doc_state_new RENAME TO doc_state;
CREATE UNIQUE INDEX idx_doc_state_item_kind ON doc_state(item_id, kind) WHERE kind IN ('note-body', 'canvas');
CREATE INDEX idx_doc_state_item ON doc_state(item_id);
CREATE INDEX idx_doc_state_unmaterialized ON doc_state(doc_id) WHERE materialized_seq < last_seq;
CREATE INDEX idx_doc_state_dirty ON doc_state(last_edit_at) WHERE snapshotted_seq < last_seq;
CREATE TABLE doc_updates_new (
  doc_id TEXT NOT NULL REFERENCES doc_state(doc_id) ON DELETE CASCADE,
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  update_bytes BLOB NOT NULL,
  bytes INTEGER NOT NULL CHECK (bytes >= 0),
  origin TEXT NOT NULL DEFAULT 'client' CHECK (origin IN ('client', 'hub-repair', 'restore')),
  device_id TEXT,
  at TEXT NOT NULL,
  PRIMARY KEY (doc_id, seq)
) STRICT;
INSERT INTO doc_updates_new(doc_id, item_id, seq, update_bytes, bytes, origin, device_id, at)
  SELECT 'note-body:' || item_id, item_id, seq, update_bytes, bytes, origin, device_id, at FROM doc_updates ORDER BY item_id, seq;
DROP TABLE doc_updates;
ALTER TABLE doc_updates_new RENAME TO doc_updates;
CREATE INDEX idx_doc_updates_item ON doc_updates(item_id);
CREATE TABLE doc_snapshots_new (
  id TEXT PRIMARY KEY,
  doc_id TEXT NOT NULL REFERENCES doc_state(doc_id) ON DELETE CASCADE,
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK (seq >= 0),
  state BLOB NOT NULL,
  bytes INTEGER NOT NULL CHECK (bytes >= 0),
  kind TEXT NOT NULL CHECK (kind IN ('idle', 'pre-restore', 'named', 'restore-base')),
  label TEXT CHECK (label IS NULL OR length(label) BETWEEN 1 AND 120),
  created_at TEXT NOT NULL
) STRICT;
INSERT INTO doc_snapshots_new(rowid, id, doc_id, item_id, seq, state, bytes, kind, label, created_at)
  SELECT rowid, id, 'note-body:' || item_id, item_id, seq, state, bytes, kind, label, created_at FROM doc_snapshots ORDER BY rowid;
DROP TABLE doc_snapshots;
ALTER TABLE doc_snapshots_new RENAME TO doc_snapshots;
CREATE INDEX idx_doc_snapshots_item ON doc_snapshots(item_id, created_at DESC, id);
CREATE INDEX idx_doc_snapshots_doc ON doc_snapshots(doc_id, created_at DESC, id);
CREATE INDEX idx_doc_snapshots_kind ON doc_snapshots(kind, created_at);
`,
};
