import type { Migration } from '@dude-devtools/sqlite-store';

/**
 * SaveSphere content store schema v10 (32-SS2, Milestone 869, PD-168, PD-176): full-text search. Two FTS5 tables, both EXTERNAL CONTENT, so no
 * text is stored twice: the index holds tokens, the text stays in the table the owner's content already lives in.
 *
 * `doc_blocks_fts(text)` indexes the passages of `doc_blocks` (migration 0008; one row per non-empty text block). `items_fts(title)` indexes
 * `items.title`. They are separate indexes because a title is not a passage (it has no block, no field kind and is edited by a metadata
 * operation rather than a document update); the search service queries both with the same MATCH expression and ranks an item by its better hit
 * (a title hit counts double), so a note is found by its title and by any of its blocks. A term match therefore has to sit inside ONE title or
 * ONE passage: terms are ANDed within a row, not across an item's rows (PD-168 indexes passages).
 *
 * Both use `tokenize = 'unicode61 remove_diacritics 2'` (case and diacritic folding, composed or decomposed) and `prefix = '2 3'` (2 and 3 letter
 * prefix indexes; longer prefixes scan the term list, which is fast enough at the 50,000-item target). The content tables are ordinary rowid tables
 * (`doc_blocks` has a composite primary key, `items` a text one), so the FTS `rowid` is the content row's implicit `rowid`. The Hub never runs
 * `VACUUM` on the live `savesphere.db` (which could renumber such rowids); a backup's `VACUUM INTO` copy has its FTS emptied (`delete-all`) and a
 * restore REBUILDS both indexes from the copy's own rows (`rebuildSearchIndex`), so a renumbered copy cannot leave a stale mapping.
 *
 * Maintenance is by triggers, so it covers every writer: the materializer's delete-and-reinsert of an item's passages, a title edit, a conflict
 * copy, and the `ON DELETE CASCADE` of a purge (SQLite fires a table's triggers for rows removed by a foreign-key cascade). `items_fts` triggers are
 * guarded by `type IN ('note', 'file')`: the vault types (PD-176) are never indexed, and they cannot be written into `items` today (its CHECK); a
 * future migration that widens the CHECK keeps the guard. A passage trigger cannot check the type (a cascaded delete runs after the parent row is
 * gone), so the rule for passages is that the item exists as a note or a file, and the query joins `items` and refuses any other type again.
 * Trash and restore change no index: the query filters on `items.trashed_at`.
 *
 * A migration applied to a store that already has content builds the index from it (`rebuild`). The FTS tables and their shadow tables are derived
 * state: `SAVESPHERE_FTS_TABLES` in `backup/snapshot.ts` classifies them (emptied in a backup, rebuilt after a restore).
 * Never edit once shipped.
 */
export const saveSphereMigration0010: Migration = {
  version: 10,
  name: 'search',
  minReaderVersion: 10,
  sql: `
CREATE VIRTUAL TABLE doc_blocks_fts USING fts5(text, content = 'doc_blocks', content_rowid = 'rowid', tokenize = 'unicode61 remove_diacritics 2', prefix = '2 3');
CREATE VIRTUAL TABLE items_fts USING fts5(title, content = 'items', content_rowid = 'rowid', tokenize = 'unicode61 remove_diacritics 2', prefix = '2 3');
CREATE TRIGGER doc_blocks_fts_ai AFTER INSERT ON doc_blocks BEGIN
  INSERT INTO doc_blocks_fts(rowid, text) VALUES (new.rowid, new.text);
END;
CREATE TRIGGER doc_blocks_fts_ad AFTER DELETE ON doc_blocks BEGIN
  INSERT INTO doc_blocks_fts(doc_blocks_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
END;
CREATE TRIGGER doc_blocks_fts_au AFTER UPDATE OF text ON doc_blocks BEGIN
  INSERT INTO doc_blocks_fts(doc_blocks_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
  INSERT INTO doc_blocks_fts(rowid, text) VALUES (new.rowid, new.text);
END;
CREATE TRIGGER items_fts_ai AFTER INSERT ON items WHEN new.type IN ('note', 'file') BEGIN
  INSERT INTO items_fts(rowid, title) VALUES (new.rowid, new.title);
END;
CREATE TRIGGER items_fts_ad AFTER DELETE ON items WHEN old.type IN ('note', 'file') BEGIN
  INSERT INTO items_fts(items_fts, rowid, title) VALUES ('delete', old.rowid, old.title);
END;
CREATE TRIGGER items_fts_au AFTER UPDATE OF title ON items WHEN new.type IN ('note', 'file') BEGIN
  INSERT INTO items_fts(items_fts, rowid, title) VALUES ('delete', old.rowid, old.title);
  INSERT INTO items_fts(rowid, title) VALUES (new.rowid, new.title);
END;
INSERT INTO doc_blocks_fts(doc_blocks_fts) VALUES ('rebuild');
INSERT INTO items_fts(items_fts) VALUES ('rebuild');
`,
};
