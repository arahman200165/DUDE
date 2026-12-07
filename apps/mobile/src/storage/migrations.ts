import type { SqlDatabase } from './sql';

export const MOBILE_SCHEMA_VERSION = 2;

/**
 * Migration 2 (32-SS2, Milestone 880, PD-169, PD-174): the SaveSphere replica tables. The Android replica lives in `dude-mobile.db` rather than its own file: unlike the
 * Agent there is no pre-upgrade `VACUUM INTO` copy to multiply, one connection and one serial gate already serialize every statement, and migration and `quick_check`
 * then cover it. The tables mirror the Agent's `replica-migrations.ts` (same names, so the SQL semantics match), are device-scoped, hold no workbench rows
 * and are not context-scoped, so the workbench `outbox` row ceiling never counts them (`outbox_ops` is a separate table with its own bounded lifecycle).
 * `items.type` is a CHECK over `note` and `file`, so a vault type cannot be stored. Yjs updates are opaque BLOBs: Hermes never decodes them (PD-173).
 * FTS5 is `unicode61 remove_diacritics 2` with `prefix='2 3'`, external content, kept by triggers.
 */
const REPLICA_MIGRATION = `
CREATE TABLE replica_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 0,
  confirmed INTEGER NOT NULL DEFAULT 0,
  confirmed_at TEXT,
  budget_bytes INTEGER NOT NULL,
  feed_seq INTEGER NOT NULL DEFAULT 0,
  head_seq INTEGER NOT NULL DEFAULT 0,
  last_synced_at TEXT,
  last_error TEXT,
  failure_count INTEGER NOT NULL DEFAULT 0
) STRICT;
INSERT INTO replica_state(id, budget_bytes) VALUES (1, 2147483648);

CREATE TABLE items (
  rid INTEGER PRIMARY KEY,
  item_id TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL CHECK (type IN ('note', 'file')),
  title TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  needs_review INTEGER NOT NULL DEFAULT 0,
  trashed_at TEXT,
  purge_eligible INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_edit INTEGER NOT NULL DEFAULT 0,
  conflict_of TEXT,
  created_by_device TEXT,
  sync_state TEXT NOT NULL DEFAULT 'synced' CHECK (sync_state IN ('synced', 'pending', 'failed')),
  base_json TEXT
) STRICT;
CREATE INDEX items_updated ON items (updated_at);
CREATE INDEX items_trashed ON items (trashed_at);
CREATE INDEX items_review ON items (needs_review) WHERE needs_review = 1;

CREATE TABLE collections (
  collection_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  parent_id TEXT,
  sort INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  trashed_at TEXT
) STRICT;
CREATE TABLE item_collections (
  item_id TEXT NOT NULL, collection_id TEXT NOT NULL,
  PRIMARY KEY (item_id, collection_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX item_collections_collection ON item_collections (collection_id);

CREATE TABLE tags (tag_id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL) STRICT;
CREATE TABLE item_tags (
  item_id TEXT NOT NULL, name TEXT NOT NULL,
  PRIMARY KEY (item_id, name)
) STRICT, WITHOUT ROWID;
CREATE INDEX item_tags_name ON item_tags (name);

CREATE TABLE links (
  link_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  source TEXT NOT NULL,
  from_item_id TEXT NOT NULL,
  from_block_id TEXT,
  to_item_id TEXT,
  to_block_id TEXT,
  target_text TEXT,
  label TEXT,
  created_at TEXT NOT NULL,
  local_derived INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX links_from ON links (from_item_id);
CREATE INDEX links_to ON links (to_item_id);

CREATE TABLE attachments (
  attachment_id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  name TEXT NOT NULL,
  media_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  role TEXT NOT NULL,
  trashed_at TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX attachments_item ON attachments (item_id);
CREATE INDEX attachments_sha ON attachments (sha256);

CREATE TABLE blobs (
  sha256 TEXT PRIMARY KEY,
  size INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'absent' CHECK (state IN ('absent', 'partial', 'present')),
  last_access_at INTEGER NOT NULL DEFAULT 0,
  fetched_at TEXT,
  last_error TEXT
) STRICT;

CREATE TABLE docs (
  item_id TEXT PRIMARY KEY,
  base_seq INTEGER NOT NULL DEFAULT 0,
  snapshot BLOB,
  last_seq INTEGER NOT NULL DEFAULT 0,
  remote_seq INTEGER NOT NULL DEFAULT 0,
  derived_stale INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  updated_at TEXT NOT NULL
) STRICT;
CREATE TABLE doc_updates (
  item_id TEXT NOT NULL, seq INTEGER NOT NULL, bytes BLOB NOT NULL,
  PRIMARY KEY (item_id, seq)
) STRICT, WITHOUT ROWID;
CREATE TABLE doc_pending (
  item_id TEXT NOT NULL,
  local_id INTEGER NOT NULL,
  op_id TEXT NOT NULL UNIQUE,
  bytes BLOB NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'inflight', 'failed')),
  reason TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (item_id, local_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE outbox_ops (
  op_id TEXT PRIMARY KEY,
  ord INTEGER NOT NULL UNIQUE,
  op_type TEXT NOT NULL,
  item_id TEXT,
  envelope TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'inflight', 'acked', 'conflict', 'rejected')),
  status TEXT,
  conflict_copy_id TEXT,
  deleted_edit INTEGER NOT NULL DEFAULT 0,
  applied_seq INTEGER,
  reason TEXT,
  message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
CREATE INDEX outbox_ops_state ON outbox_ops (state, ord);
CREATE INDEX outbox_ops_item ON outbox_ops (item_id);

CREATE TABLE passages (
  id INTEGER PRIMARY KEY, item_id TEXT NOT NULL, block_id TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL
) STRICT;
CREATE INDEX passages_item ON passages (item_id);
CREATE VIRTUAL TABLE passages_fts USING fts5(
  text, content='passages', content_rowid='id', tokenize='unicode61 remove_diacritics 2', prefix='2 3'
);
CREATE TRIGGER passages_ai AFTER INSERT ON passages BEGIN
  INSERT INTO passages_fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER passages_ad AFTER DELETE ON passages BEGIN
  INSERT INTO passages_fts(passages_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;
CREATE TRIGGER passages_au AFTER UPDATE ON passages BEGIN
  INSERT INTO passages_fts(passages_fts, rowid, text) VALUES ('delete', old.id, old.text);
  INSERT INTO passages_fts(rowid, text) VALUES (new.id, new.text);
END;

CREATE VIRTUAL TABLE items_fts USING fts5(
  title, content='items', content_rowid='rid', tokenize='unicode61 remove_diacritics 2', prefix='2 3'
);
CREATE TRIGGER items_fts_ai AFTER INSERT ON items BEGIN
  INSERT INTO items_fts(rowid, title) VALUES (new.rid, new.title);
END;
CREATE TRIGGER items_fts_ad AFTER DELETE ON items BEGIN
  INSERT INTO items_fts(items_fts, rowid, title) VALUES ('delete', old.rid, old.title);
END;
CREATE TRIGGER items_fts_au AFTER UPDATE OF title ON items BEGIN
  INSERT INTO items_fts(items_fts, rowid, title) VALUES ('delete', old.rid, old.title);
  INSERT INTO items_fts(rowid, title) VALUES (new.rid, new.title);
END;
`;
const MIGRATIONS = [
  `CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
   CREATE TABLE contexts (id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('standalone','environment','archive')),
     environment_id TEXT NOT NULL, device_id TEXT NOT NULL, writable INTEGER NOT NULL, local_revision INTEGER NOT NULL DEFAULT 0,
     cursor INTEGER NOT NULL DEFAULT 0, head INTEGER NOT NULL DEFAULT 0, epoch INTEGER NOT NULL DEFAULT 0,
     categories TEXT NOT NULL DEFAULT '{"favorites":false,"settings":false}', consent INTEGER NOT NULL DEFAULT 0);
   CREATE UNIQUE INDEX one_standalone ON contexts(kind) WHERE kind='standalone';
   CREATE UNIQUE INDEX one_environment ON contexts(kind) WHERE kind='environment';
   CREATE TABLE records (context_id TEXT NOT NULL REFERENCES contexts(id), entity_type TEXT NOT NULL, entity_id TEXT NOT NULL,
     payload TEXT, deleted INTEGER NOT NULL, local_revision INTEGER NOT NULL, hub_revision INTEGER,
     PRIMARY KEY(context_id,entity_type,entity_id));
   CREATE TABLE kv (context_id TEXT NOT NULL REFERENCES contexts(id), namespace TEXT NOT NULL, key TEXT NOT NULL,
     value TEXT NOT NULL, PRIMARY KEY(context_id,namespace,key));
   CREATE TABLE outbox (sequence INTEGER PRIMARY KEY AUTOINCREMENT, context_id TEXT NOT NULL REFERENCES contexts(id),
     op_id TEXT UNIQUE NOT NULL, entity_type TEXT NOT NULL, entity_id TEXT NOT NULL, body TEXT NOT NULL,
     claimed INTEGER NOT NULL DEFAULT 0, rejected TEXT);
   CREATE INDEX outbox_context ON outbox(context_id,sequence);
   CREATE TABLE snapshots (id TEXT PRIMARY KEY, context_id TEXT NOT NULL REFERENCES contexts(id), categories TEXT NOT NULL,
     cursor INTEGER NOT NULL, head INTEGER NOT NULL, epoch INTEGER NOT NULL, local_revision INTEGER NOT NULL, complete INTEGER NOT NULL DEFAULT 0);
   CREATE TABLE snapshot_records (snapshot_id TEXT NOT NULL REFERENCES snapshots(id), entity_type TEXT NOT NULL,
     entity_id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(snapshot_id,entity_type,entity_id));
   CREATE TABLE recovery_copies (id TEXT PRIMARY KEY, context_id TEXT NOT NULL, reason TEXT NOT NULL,
     created_at TEXT NOT NULL, body TEXT NOT NULL);`,
  REPLICA_MIGRATION,
] as const;

export async function migrateMobileDatabase(db: SqlDatabase): Promise<void> {
  await db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=15000;');
  await db.exclusive(async tx => {
    const current = (await tx.first<{ user_version: number }>('PRAGMA user_version'))?.user_version ?? 0;
    if (current > MOBILE_SCHEMA_VERSION) throw new Error('Mobile database is newer than this app. Upgrade the app; downgrade is refused.');
    for (let index = current; index < MIGRATIONS.length; index++) {
      await tx.exec(MIGRATIONS[index]);
      await tx.exec(`PRAGMA user_version=${index + 1}`);
    }
    const integrity = await tx.first<{ quick_check: string }>('PRAGMA quick_check');
    if (integrity?.quick_check !== 'ok') throw new Error('Mobile database integrity check failed. Preserve storage and use recovery.');
  });
}
