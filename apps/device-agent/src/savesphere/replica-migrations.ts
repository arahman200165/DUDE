import type { Migration } from '@dude/sqlite-store';

/**
 * Spike schema for `savesphere-replica.db` (PD-169): its own numbered sequence, separate from `dude-device.db`. Milestone 877
 * replaces this with the real replica schema; the FTS5 declaration (external content, `unicode61`, prefix indexes) is the
 * part proved here.
 */
export const REPLICA_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'replica-spike',
    minReaderVersion: 1,
    sql: `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at TEXT NOT NULL) STRICT;
CREATE TABLE items (
  item_id TEXT PRIMARY KEY, type TEXT NOT NULL, title TEXT NOT NULL, updated_at TEXT NOT NULL
) STRICT;
CREATE TABLE doc_updates (
  doc_id TEXT NOT NULL, seq INTEGER NOT NULL, bytes BLOB NOT NULL,
  PRIMARY KEY (doc_id, seq)
) STRICT, WITHOUT ROWID;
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
`,
  },
];
