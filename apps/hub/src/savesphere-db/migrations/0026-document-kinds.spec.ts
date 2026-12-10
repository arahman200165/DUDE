import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checksumOf, getMeta } from '@dude-devtools/sqlite-store';
import type { Db } from '@dude-devtools/sqlite-store';
import { canvasDocId, noteBodyDocId } from '@dude-devtools/savesphere';
import { hubPaths } from '../../config/data-dir.js';
import { openSaveSphereDb } from '../open.js';
import { SAVESPHERE_MIGRATIONS } from './index.js';
import { saveSphereMigration0026 } from './0026-document-kinds.js';

const T = '2026-12-10T00:00:00.000Z';
const T2 = '2026-12-10T01:00:00.000Z';
const SHA = 'a'.repeat(64);

function openReady(migrations = SAVESPHERE_MIGRATIONS, dir = mkdtempSync(path.join(os.tmpdir(), 'ss-0026-'))): { db: Db; close: () => void; dir: string } {
  const opened = openSaveSphereDb(hubPaths(dir), { migrations });
  if (opened.status !== 'ready') throw new Error('expected ready');
  return { db: opened.store.db, close: () => opened.store.close(), dir };
}
const count = (db: Db, table: string): number => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const names = (db: Db, type: 'index' | 'trigger', table: string): string[] =>
  (db.prepare('SELECT name FROM sqlite_master WHERE type = ? AND tbl_name = ? AND name NOT LIKE ? ORDER BY name').all(type, table, 'sqlite_autoindex%') as Array<{ name: string }>).map((r) => r.name);
const columns = (db: Db, table: string): string[] => (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
const titleHits = (db: Db, term: string): string[] =>
  (db.prepare('SELECT i.id AS id FROM items_fts JOIN items i ON i.rowid = items_fts.rowid WHERE items_fts MATCH ? ORDER BY i.id').all(term) as Array<{ id: string }>).map((r) => r.id);

/** Seeds a version-25 store: items of every live type, a document with a log and history, passages, an attachment and the item children. */
function seed(db: Db): void {
  const item = db.prepare('INSERT INTO items(id, type, title, pinned, revision, created_at, updated_at, conflict_of, inbox_at, inbox_reason, source_meta) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  item.run('a', 'note', 'Tide tables', 1, 3, T, T2, null, null, null, null);
  item.run('f', 'file', 'Harbour chart', 0, 1, T, T, null, T2, 'capture', '{"k":1}');
  item.run('b', 'bookmark', 'Marina site', 0, 1, T, T, null, null, null, null);
  item.run('copy', 'note', 'Tide tables (conflict)', 0, 1, T, T2, 'a', T2, 'needs-review', null);
  db.prepare("INSERT INTO tags(id, name, created_at) VALUES('t1', 'Tides', ?)").run(T);
  db.prepare("INSERT INTO item_tags(item_id, tag_id, added_at) VALUES('a', 't1', ?)").run(T);
  db.prepare("INSERT INTO doc_state(item_id, state, state_bytes, last_seq, last_edit_at, snapshotted_seq, materialized_seq, updated_at) VALUES('a', x'0102', 2, 2, ?, 1, 2, ?)").run(T2, T2);
  db.prepare("INSERT INTO doc_state(item_id, state, state_bytes, updated_at) VALUES('copy', x'00', 1, ?)").run(T);
  const update = db.prepare("INSERT INTO doc_updates(item_id, seq, update_bytes, bytes, origin, device_id, at) VALUES(?, ?, ?, ?, ?, ?, ?)");
  update.run('a', 1, new Uint8Array([1]), 1, 'client', 'dev-1', T);
  update.run('a', 2, new Uint8Array([2]), 1, 'hub-repair', null, T2);
  db.prepare("INSERT INTO doc_snapshots(id, item_id, seq, state, bytes, kind, label, created_at) VALUES('s1', 'a', 1, x'01', 1, 'named', 'Before', ?)").run(T);
  db.prepare("INSERT INTO doc_snapshots(id, item_id, seq, state, bytes, kind, created_at) VALUES('s2', 'a', 2, x'0102', 2, 'idle', ?)").run(T2);
  db.prepare("INSERT INTO doc_blocks(item_id, ordinal, block_id, kind, text, hash) VALUES('a', 0, 'b0', 'paragraph', 'low water at dawn', 'h')").run();
  db.prepare("INSERT INTO blobs(sha256, size, created_at) VALUES(?, 3, ?)").run(SHA, T);
  db.prepare("INSERT INTO attachments(id, item_id, blob_sha256, name, media_type, size, role, created_at) VALUES('at1', 'f', ?, 'chart.pdf', 'application/pdf', 3, 'original', ?)").run(SHA, T);
}

describe('savesphere.db migration 0026 document kinds', () => {
  it('is registered twenty-sixth and floors the reader at 26', () => {
    expect(SAVESPHERE_MIGRATIONS[25]).toBe(saveSphereMigration0026);
    expect(saveSphereMigration0026).toMatchObject({ version: 26, name: 'document-kinds', minReaderVersion: 26, foreignKeysOff: true });
    expect(checksumOf(saveSphereMigration0026)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('upgrades a store at version 25 and an older Hub refuses the upgraded database', () => {
    const before = openReady(SAVESPHERE_MIGRATIONS.slice(0, 25));
    expect(getMeta(before.db, 'schema_version')).toBe('25');
    before.close();
    const after = openReady(SAVESPHERE_MIGRATIONS.slice(0, 26), before.dir);
    expect(getMeta(after.db, 'schema_version')).toBe('26');
    expect(getMeta(after.db, 'min_reader_version')).toBe('26');
    after.close();
    expect(openSaveSphereDb(hubPaths(before.dir), { migrations: SAVESPHERE_MIGRATIONS.slice(0, 25) }).status).toBe('incompatible');
  });

  it('keeps every item row, index, trigger and title hit and carries the same columns', () => {
    const before = openReady(SAVESPHERE_MIGRATIONS.slice(0, 25));
    seed(before.db);
    const columnsBefore = columns(before.db, 'items');
    const rowsBefore = before.db.prepare(`SELECT rowid, ${columnsBefore.join(', ')} FROM items ORDER BY rowid`).all();
    const indexesBefore = names(before.db, 'index', 'items');
    const triggersBefore = names(before.db, 'trigger', 'items');
    const revisionsBefore = before.db.prepare('SELECT * FROM item_revisions ORDER BY item_id, revision').all();
    expect(titleHits(before.db, 'tide')).toEqual(['a', 'copy']);
    before.close();

    const { db, close } = openReady(SAVESPHERE_MIGRATIONS.slice(0, 26), before.dir);
    expect(columns(db, 'items')).toEqual(columnsBefore);
    expect(db.prepare(`SELECT rowid, ${columnsBefore.join(', ')} FROM items ORDER BY rowid`).all()).toEqual(rowsBefore);
    expect(names(db, 'index', 'items')).toEqual(indexesBefore);
    expect(names(db, 'trigger', 'items')).toEqual(triggersBefore);
    expect(db.prepare('SELECT * FROM item_revisions ORDER BY item_id, revision').all()).toEqual(revisionsBefore);
    expect(titleHits(db, 'tide')).toEqual(['a', 'copy']);
    expect(titleHits(db, 'harbour')).toEqual(['f']);
    expect(count(db, 'item_tags')).toBe(1);
    expect(count(db, 'attachments')).toBe(1);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
    expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
    close();
  });

  it('turns every existing document into a note-body with the derived doc_id and keeps its log, history and passages', () => {
    const before = openReady(SAVESPHERE_MIGRATIONS.slice(0, 25));
    seed(before.db);
    before.close();
    const { db, close } = openReady(SAVESPHERE_MIGRATIONS.slice(0, 26), before.dir);
    expect(db.prepare('SELECT doc_id, item_id, kind, state_bytes, last_seq, last_edit_at, snapshotted_seq, materialized_seq, updated_at FROM doc_state ORDER BY item_id').all()).toEqual([
      { doc_id: noteBodyDocId('a'), item_id: 'a', kind: 'note-body', state_bytes: 2, last_seq: 2, last_edit_at: T2, snapshotted_seq: 1, materialized_seq: 2, updated_at: T2 },
      { doc_id: noteBodyDocId('copy'), item_id: 'copy', kind: 'note-body', state_bytes: 1, last_seq: 0, last_edit_at: null, snapshotted_seq: 0, materialized_seq: 0, updated_at: T },
    ]);
    // The SQL rule and the TypeScript helper agree.
    expect(db.prepare("SELECT 'note-body:' || item_id AS d FROM doc_state WHERE item_id = 'a'").get()).toEqual({ d: noteBodyDocId('a') });
    expect(db.prepare('SELECT doc_id, item_id, seq, origin, device_id FROM doc_updates ORDER BY seq').all()).toEqual([
      { doc_id: noteBodyDocId('a'), item_id: 'a', seq: 1, origin: 'client', device_id: 'dev-1' },
      { doc_id: noteBodyDocId('a'), item_id: 'a', seq: 2, origin: 'hub-repair', device_id: null },
    ]);
    expect(db.prepare('SELECT id, doc_id, item_id, seq, kind, label FROM doc_snapshots ORDER BY id').all()).toEqual([
      { id: 's1', doc_id: noteBodyDocId('a'), item_id: 'a', seq: 1, kind: 'named', label: 'Before' },
      { id: 's2', doc_id: noteBodyDocId('a'), item_id: 'a', seq: 2, kind: 'idle', label: null },
    ]);
    expect(count(db, 'doc_blocks')).toBe(1);
    close();
  });

  it('accepts a canvas item and a canvas document, refuses other types and kinds, and keeps one body and one canvas per item', () => {
    const { db, close } = openReady();
    const item = (id: string, type: string): void => { db.prepare('INSERT INTO items(id, type, title, created_at, updated_at) VALUES(?, ?, ?, ?, ?)').run(id, type, 'Reef sketch', T, T); };
    expect(() => item('c1', 'canvas')).not.toThrow();
    expect(titleHits(db, 'reef')).toEqual(['c1']); // a canvas title is searchable
    expect(db.prepare("SELECT COUNT(*) AS n FROM item_revisions WHERE item_id = 'c1'").get()).toEqual({ n: 1 });
    for (const bad of ['secure-note', 'credential', 'id-record', 'folder']) expect(() => item(`x-${bad}`, bad)).toThrow();
    const doc = (docId: string, itemId: string, kind: string): void => {
      db.prepare('INSERT INTO doc_state(doc_id, item_id, kind, state, state_bytes, updated_at) VALUES(?, ?, ?, x\'00\', 1, ?)').run(docId, itemId, kind, T);
    };
    expect(() => doc(canvasDocId('c1'), 'c1', 'canvas')).not.toThrow();
    expect(() => doc('canvas:again', 'c1', 'canvas')).toThrow(); // one canvas per item
    expect(() => doc(noteBodyDocId('c1'), 'c1', 'note-body')).not.toThrow();
    expect(() => doc('note-body:again', 'c1', 'note-body')).toThrow(); // one body per item
    expect(() => doc('pdf-annotations:l1', 'c1', 'pdf-annotations')).not.toThrow();
    expect(() => doc('pdf-annotations:l2', 'c1', 'pdf-annotations')).not.toThrow(); // several layers per item
    expect(() => doc('ink:1', 'c1', 'ink')).toThrow();
    expect(() => doc('canvas:missing', 'missing', 'canvas')).toThrow(); // a real item
    close();
  });

  it('keys updates and snapshots on the document and cascades them from the document and the item', () => {
    const { db, close } = openReady();
    db.prepare("INSERT INTO items(id, type, title, created_at, updated_at) VALUES('n', 'note', 'N', ?, ?)").run(T, T);
    db.prepare("INSERT INTO items(id, type, title, created_at, updated_at) VALUES('c', 'canvas', 'C', ?, ?)").run(T, T);
    for (const [docId, itemId, kind] of [['note-body:n', 'n', 'note-body'], ['canvas:c', 'c', 'canvas'], ['pdf-annotations:l', 'n', 'pdf-annotations']] as const) {
      db.prepare("INSERT INTO doc_state(doc_id, item_id, kind, state, state_bytes, updated_at) VALUES(?, ?, ?, x'00', 1, ?)").run(docId, itemId, kind, T);
      db.prepare("INSERT INTO doc_updates(doc_id, item_id, seq, update_bytes, bytes, at) VALUES(?, ?, 1, x'00', 1, ?)").run(docId, itemId, T);
      db.prepare("INSERT INTO doc_snapshots(id, doc_id, item_id, seq, state, bytes, kind, created_at) VALUES(?, ?, ?, 1, x'00', 1, 'idle', ?)").run(`s-${kind}`, docId, itemId, T);
    }
    // The log is numbered per document: the same number on two documents of one item is fine, twice on one is not.
    expect(() => db.prepare("INSERT INTO doc_updates(doc_id, item_id, seq, update_bytes, bytes, at) VALUES('pdf-annotations:l', 'n', 2, x'00', 1, ?)").run(T)).not.toThrow();
    expect(() => db.prepare("INSERT INTO doc_updates(doc_id, item_id, seq, update_bytes, bytes, at) VALUES('pdf-annotations:l', 'n', 2, x'00', 1, ?)").run(T)).toThrow();
    expect(() => db.prepare("INSERT INTO doc_updates(doc_id, item_id, seq, update_bytes, bytes, at) VALUES('missing', 'n', 1, x'00', 1, ?)").run(T)).toThrow();
    db.prepare("DELETE FROM doc_state WHERE doc_id = 'pdf-annotations:l'").run();
    expect(count(db, 'doc_updates')).toBe(2);
    expect(count(db, 'doc_snapshots')).toBe(2);
    db.prepare("DELETE FROM items WHERE id = 'n'").run();
    expect(db.prepare('SELECT doc_id FROM doc_state ORDER BY doc_id').all()).toEqual([{ doc_id: 'canvas:c' }]);
    expect(count(db, 'doc_updates')).toBe(1);
    expect(count(db, 'doc_snapshots')).toBe(1);
    close();
  });
});
