import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checksumOf, getMeta } from '@dude-devtools/sqlite-store';
import type { Db } from '@dude-devtools/sqlite-store';
import { hubPaths } from '../../config/data-dir.js';
import { openSaveSphereDb } from '../open.js';
import { SAVESPHERE_MIGRATIONS } from './index.js';
import { saveSphereMigration0015 } from './0015-capture-items.js';

const T = '2026-12-07T00:00:00.000Z';
const T2 = '2026-12-07T01:00:00.000Z';
const SHA = 'a'.repeat(64);

function openReady(migrations = SAVESPHERE_MIGRATIONS, dir = mkdtempSync(path.join(os.tmpdir(), 'ss-0015-'))): { db: Db; close: () => void; dir: string } {
  const opened = openSaveSphereDb(hubPaths(dir), { migrations });
  if (opened.status !== 'ready') throw new Error('expected ready');
  return { db: opened.store.db, close: () => opened.store.close(), dir };
}
const count = (db: Db, table: string): number => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const names = (db: Db, type: 'index' | 'trigger', table: string): string[] =>
  (db.prepare('SELECT name FROM sqlite_master WHERE type = ? AND tbl_name = ? AND name NOT LIKE ? ORDER BY name').all(type, table, 'sqlite_autoindex%') as Array<{ name: string }>).map((r) => r.name);
const titleHits = (db: Db, term: string): string[] =>
  (db.prepare('SELECT i.id AS id FROM items_fts JOIN items i ON i.rowid = items_fts.rowid WHERE items_fts MATCH ? ORDER BY i.id').all(term) as Array<{ id: string }>).map((r) => r.id);

/** The shape of `items` at version 14: the columns a rebuild must carry over unchanged. */
const OLD_COLUMNS = 'id, type, title, pinned, archived, needs_review, purge_eligible, deleted_edit, trashed_at, revision, created_at, updated_at, created_by_device, conflict_of';

/** Seeds a version-14 store with every kind of row that references `items`. */
function seed(db: Db): void {
  const item = db.prepare(`INSERT INTO items(id, type, title, pinned, archived, needs_review, purge_eligible, deleted_edit, trashed_at, revision, created_at, updated_at, created_by_device, conflict_of)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  item.run('a', 'note', 'Tide tables', 1, 0, 0, 0, 0, null, 3, T, T2, 'dev-1', null);
  item.run('f', 'file', 'Harbour chart', 0, 1, 0, 0, 0, null, 1, T, T, null, null);
  item.run('copy', 'note', 'Tide tables (conflict)', 0, 0, 1, 0, 0, null, 1, T, T2, null, 'a');
  item.run('gone', 'note', 'Edited after delete', 0, 0, 1, 0, 1, T2, 2, T, T2, null, null);
  item.run('purgeable', 'note', 'Old', 0, 0, 0, 1, 0, T, 1, T, T, null, null);
  db.prepare('UPDATE items SET revision = 4, updated_at = ? WHERE id = ?').run(T2, 'a');
  db.prepare("INSERT INTO collections(id, name, created_at, updated_at) VALUES('c1', 'Sailing', ?, ?)").run(T, T);
  db.prepare("INSERT INTO collection_members(item_id, collection_id, added_at) VALUES('a', 'c1', ?)").run(T);
  db.prepare("INSERT INTO tags(id, name, created_at) VALUES('t1', 'Tides', ?)").run(T);
  db.prepare("INSERT INTO item_tags(item_id, tag_id, added_at) VALUES('a', 't1', ?)").run(T);
  db.prepare("INSERT INTO links(id, from_item_id, to_item_id, target_text, source, created_at) VALUES('l1', 'copy', 'a', 'Tide tables', 'manual', ?)").run(T);
  db.prepare("INSERT INTO doc_state(item_id, state, state_bytes, updated_at) VALUES('a', x'00', 1, ?)").run(T);
  db.prepare("INSERT INTO doc_updates(item_id, seq, update_bytes, bytes, at) VALUES('a', 1, x'00', 1, ?)").run(T);
  db.prepare("INSERT INTO doc_snapshots(id, item_id, seq, state, bytes, kind, created_at) VALUES('s1', 'a', 1, x'00', 1, 'idle', ?)").run(T);
  db.prepare("INSERT INTO doc_blocks(item_id, ordinal, block_id, kind, text, hash) VALUES('a', 0, 'b0', 'paragraph', 'low water at dawn', 'h')").run();
  db.prepare("INSERT INTO blobs(sha256, size, created_at) VALUES(?, 3, ?)").run(SHA, T);
  db.prepare("INSERT INTO attachments(id, item_id, blob_sha256, name, media_type, size, role, created_at) VALUES('at1', 'f', ?, 'chart.pdf', 'application/pdf', 3, 'original', ?)").run(SHA, T);
}

describe('savesphere.db migration 0015 capture items', () => {
  it('is registered fifteenth and floors the reader at 15', () => {
    expect(SAVESPHERE_MIGRATIONS[14]).toBe(saveSphereMigration0015);
    expect(saveSphereMigration0015).toMatchObject({ version: 15, name: 'capture-items', minReaderVersion: 15, foreignKeysOff: true });
  });

  it('keeps its checksum (a shipped migration is never edited)', () => {
    expect(checksumOf(saveSphereMigration0015)).toBe('1f28af8d515b5250ad8e891605c1b50a9308cbf74d471cb0a0a60002fc7a685c');
  });

  it('upgrades a store at version 14 and an older Hub refuses the upgraded database', () => {
    const before = openReady(SAVESPHERE_MIGRATIONS.slice(0, 14));
    expect(getMeta(before.db, 'schema_version')).toBe('14');
    before.close();
    const after = openReady(SAVESPHERE_MIGRATIONS.slice(0, 15), before.dir);
    expect(getMeta(after.db, 'schema_version')).toBe('15');
    expect(getMeta(after.db, 'min_reader_version')).toBe('15');
    after.close();
    expect(openSaveSphereDb(hubPaths(before.dir), { migrations: SAVESPHERE_MIGRATIONS.slice(0, 14) }).status).toBe('incompatible');
  });

  it('rebuilds a populated store without losing a row, a child, an index, a trigger or a full-text hit', () => {
    const before = openReady(SAVESPHERE_MIGRATIONS.slice(0, 14));
    seed(before.db);
    const rowsBefore = before.db.prepare(`SELECT rowid, ${OLD_COLUMNS} FROM items ORDER BY rowid`).all();
    const childCounts = ['collection_members', 'item_tags', 'links', 'doc_state', 'doc_updates', 'doc_snapshots', 'doc_blocks', 'attachments', 'item_revisions', 'items_fts_docsize']
      .map((table) => [table, count(before.db, table)] as const);
    const revisionsBefore = before.db.prepare('SELECT * FROM item_revisions ORDER BY item_id, revision').all();
    const indexesBefore = names(before.db, 'index', 'items');
    expect(titleHits(before.db, 'tide')).toEqual(['a', 'copy']);
    before.close();

    const { db, close } = openReady(SAVESPHERE_MIGRATIONS.slice(0, 15), before.dir);
    expect(db.prepare(`SELECT rowid, ${OLD_COLUMNS} FROM items ORDER BY rowid`).all()).toEqual(rowsBefore);
    for (const [table, n] of childCounts) expect(count(db, table), table).toBe(n);
    expect(db.prepare('SELECT * FROM item_revisions ORDER BY item_id, revision').all()).toEqual(revisionsBefore);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
    expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
    expect(indexesBefore.every((name) => names(db, 'index', 'items').includes(name))).toBe(true);
    expect(names(db, 'index', 'items')).toEqual(expect.arrayContaining(['idx_items_inbox', 'idx_items_snoozed']));
    expect(names(db, 'trigger', 'items')).toEqual(['item_revisions_ai', 'item_revisions_au', 'item_revisions_fields', 'items_fts_ad', 'items_fts_ai', 'items_fts_au']);
    expect(titleHits(db, 'tide')).toEqual(['a', 'copy']);
    expect(titleHits(db, 'harbour')).toEqual(['f']);

    // The children still point at the new table: enforcement holds, the cascades fire, SET NULL still applies to a conflict copy.
    expect(() => db.prepare("INSERT INTO item_tags(item_id, tag_id, added_at) VALUES('missing', 't1', ?)").run(T)).toThrow();
    expect(() => db.prepare("INSERT INTO doc_blocks(item_id, ordinal, block_id, kind, text, hash) VALUES('missing', 0, 'b', 'paragraph', 'x', 'h')").run()).toThrow();
    db.prepare("DELETE FROM items WHERE id = 'a'").run();
    expect(db.prepare("SELECT conflict_of FROM items WHERE id = 'copy'").get()).toEqual({ conflict_of: null });
    for (const table of ['collection_members', 'item_tags', 'doc_state', 'doc_updates', 'doc_snapshots', 'doc_blocks']) expect(count(db, table), table).toBe(0);
    expect(count(db, 'links')).toBe(0); // the link pointed at the purged item
    expect(titleHits(db, 'tide')).toEqual(['copy']); // the delete trigger kept the index in step
    expect(count(db, 'attachments')).toBe(1);
    close();
  });

  it('backfills the inbox from the needs-review flag and leaves every other item out of it', () => {
    const before = openReady(SAVESPHERE_MIGRATIONS.slice(0, 14));
    seed(before.db);
    before.close();
    const { db, close } = openReady(SAVESPHERE_MIGRATIONS.slice(0, 15), before.dir);
    const rows = db.prepare('SELECT id, inbox_at, inbox_reason, snoozed_until, source_meta, needs_review FROM items ORDER BY id').all();
    expect(rows).toEqual([
      { id: 'a', inbox_at: null, inbox_reason: null, snoozed_until: null, source_meta: null, needs_review: 0 },
      { id: 'copy', inbox_at: T2, inbox_reason: 'needs-review', snoozed_until: null, source_meta: null, needs_review: 1 },
      { id: 'f', inbox_at: null, inbox_reason: null, snoozed_until: null, source_meta: null, needs_review: 0 },
      { id: 'gone', inbox_at: null, inbox_reason: null, snoozed_until: null, source_meta: null, needs_review: 1 }, // trashed: not in the inbox
      { id: 'purgeable', inbox_at: null, inbox_reason: null, snoozed_until: null, source_meta: null, needs_review: 0 },
    ]);
    close();
  });

  it('accepts the bookmark type (and indexes its title) but still refuses a vault type, and keeps the old rules', () => {
    const { db, close } = openReady();
    const insert = (id: string, type: string, extra: Record<string, string | number | null> = {}): void => {
      const row = { inbox_at: null, inbox_reason: null, snoozed_until: null, source_meta: null, pinned: 0, trashed_at: null, purge_eligible: 0, ...extra };
      db.prepare('INSERT INTO items(id, type, title, pinned, trashed_at, purge_eligible, inbox_at, inbox_reason, snoozed_until, source_meta, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, type, 'Reef notes', row.pinned, row.trashed_at, row.purge_eligible, row.inbox_at, row.inbox_reason, row.snoozed_until, row.source_meta, T, T);
    };
    expect(() => insert('b', 'bookmark')).not.toThrow();
    expect(titleHits(db, 'reef')).toEqual(['b']);
    db.prepare("UPDATE items SET title = 'Coral' WHERE id = 'b'").run();
    expect(titleHits(db, 'reef')).toEqual([]);
    expect(titleHits(db, 'coral')).toEqual(['b']);
    expect(db.prepare("SELECT COUNT(*) AS n FROM item_revisions WHERE item_id = 'b'").get()).toEqual({ n: 1 }); // the revision trigger fired
    for (const vault of ['secure-note', 'credential', 'id-record', 'folder']) expect(() => insert(`v-${vault}`, vault)).toThrow();
    expect(() => insert('p', 'note', { pinned: 2 })).toThrow();
    expect(() => insert('pe', 'note', { purge_eligible: 1 })).toThrow();
    db.prepare("INSERT INTO items(id, type, created_at, updated_at) VALUES('d', 'note', ?, ?)").run(T, T);
    expect(db.prepare("SELECT title, revision, inbox_at, inbox_reason FROM items WHERE id = 'd'").get()).toEqual({ title: '', revision: 1, inbox_at: null, inbox_reason: null });
    close();
  });

  it('holds the closed inbox reasons, requires inbox_at for a reason and keeps source_meta valid JSON', () => {
    const { db, close } = openReady();
    const insert = (id: string, extra: { at?: string | null; reason?: string | null; snooze?: string | null; meta?: string | null }): void => {
      db.prepare('INSERT INTO items(id, type, inbox_at, inbox_reason, snoozed_until, source_meta, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, 'note', extra.at ?? null, extra.reason ?? null, extra.snooze ?? null, extra.meta ?? null, T, T);
    };
    for (const reason of ['capture', 'duplicate', 'needs-review', 'import-report']) expect(() => insert(`r-${reason}`, { at: T, reason })).not.toThrow();
    expect(() => insert('bad-reason', { at: T, reason: 'other' })).toThrow();
    expect(() => insert('reason-no-at', { reason: 'capture' })).toThrow();
    expect(() => insert('at-only', { at: T })).not.toThrow();
    expect(() => insert('snoozed', { snooze: T2 })).not.toThrow();
    expect(() => insert('meta-ok', { meta: '{"chat":"Crew","ids":[1,2]}' })).not.toThrow();
    expect(() => insert('meta-bad', { meta: '{not json' })).toThrow();
    close();
  });

  it('serves the inbox list and the snooze filter from partial indexes', () => {
    const { db, close } = openReady();
    const plan = (sql: string): string => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>).map((r) => r.detail).join(' | ');
    expect(plan('SELECT id FROM items WHERE inbox_at IS NOT NULL AND trashed_at IS NULL ORDER BY inbox_at DESC, id')).toContain('idx_items_inbox');
    expect(plan('SELECT id FROM items WHERE snoozed_until IS NOT NULL AND snoozed_until > ?')).toContain('idx_items_snoozed');
    close();
  });
});
