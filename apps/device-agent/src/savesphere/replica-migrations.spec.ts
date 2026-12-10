import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MigrationChecksumError, allRows, getMeta, openSqliteDatabase, runMigrations } from '@dude-devtools/sqlite-store';
import type { Db } from '@dude-devtools/sqlite-store';
import { REPLICA_DB_FILE, openReplicaDatabase } from './replica-db.js';
import { REPLICA_MIGRATIONS } from './replica-migrations.js';

const dirs: string[] = [];
const dbs: Db[] = [];
afterEach(() => {
  while (dbs.length > 0) { try { dbs.pop()?.close(); } catch { /* closed */ } }
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});
const tmp = (): string => { const d = mkdtempSync(path.join(tmpdir(), 'dude-replica-')); dirs.push(d); return d; };
const NOW = (): Date => new Date('2026-12-06T10:00:00Z');

describe('savesphere-replica.db migrations (PD-169)', () => {
  it('is its own file with its own numbered sequence and the real schema', () => {
    const dir = tmp();
    const opened = openReplicaDatabase(dir, { now: NOW });
    if (opened.status !== 'ready') throw new Error(opened.message);
    dbs.push(opened.db);
    expect(path.basename(opened.path)).toBe(REPLICA_DB_FILE);
    expect(REPLICA_DB_FILE).not.toBe('dude-devtools-device.db');
    expect(opened.schemaVersion).toBe(2);
    const names = allRows<{ name: string }>(opened.db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table') AND name NOT LIKE '%_fts_%' ORDER BY name")).map((r) => r.name);
    for (const table of ['items', 'collections', 'item_collections', 'tags', 'item_tags', 'links', 'attachments', 'blobs', 'docs', 'doc_updates', 'doc_pending', 'outbox_ops', 'passages', 'replica_state', 'passages_fts', 'items_fts']) {
      expect(names).toContain(table);
    }
    const fts = (opened.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'passages_fts'").get() as { sql: string }).sql;
    expect(fts).toContain("tokenize='unicode61 remove_diacritics 2'");
    expect(fts).toContain("prefix='2 3'");
    const state = opened.db.prepare('SELECT enabled, confirmed, budget_bytes FROM replica_state').get() as { enabled: number; confirmed: number; budget_bytes: number };
    expect(state).toEqual({ enabled: 0, confirmed: 0, budget_bytes: 10 * 1024 ** 3 });
  });

  it('is idempotent and keeps its data across a reopen', () => {
    const dir = tmp();
    const first = openReplicaDatabase(dir, { now: NOW });
    if (first.status !== 'ready') throw new Error(first.message);
    first.db.prepare("INSERT INTO items(item_id, type, title, created_at, updated_at) VALUES('a', 'note', 'Kept', 't', 't')").run();
    first.db.close();
    const second = openReplicaDatabase(dir, { now: NOW });
    if (second.status !== 'ready') throw new Error(second.message);
    dbs.push(second.db);
    expect(second.schemaVersion).toBe(2);
    expect(second.db.prepare('SELECT title FROM items').get()).toEqual({ title: 'Kept' });
    expect(runMigrations(second.db, REPLICA_MIGRATIONS, { backupDir: path.join(dir, 'b'), now: NOW })).toEqual({ status: 'ready', from: 2, to: 2 });
  });

  it('refuses a migration that changed after it was applied (checksum tamper)', () => {
    const dir = tmp();
    const first = openReplicaDatabase(dir, { now: NOW });
    if (first.status !== 'ready') throw new Error(first.message);
    first.db.close();
    const tampered = REPLICA_MIGRATIONS.map((m) => ({ ...m, sql: `${m.sql}\n-- edited after shipping` }));
    expect(() => openReplicaDatabase(dir, { now: NOW, migrations: tampered })).toThrow(MigrationChecksumError);
  });

  it('takes its own pre-upgrade backup in its own directory when a later migration is added', () => {
    const dir = tmp();
    const first = openReplicaDatabase(dir, { now: NOW });
    if (first.status !== 'ready') throw new Error(first.message);
    first.db.close();
    const next = [...REPLICA_MIGRATIONS, { version: 3, name: 'test-next', minReaderVersion: 1, sql: 'CREATE TABLE extra (x INTEGER) STRICT;' }];
    const upgraded = openReplicaDatabase(dir, { now: NOW, migrations: next });
    if (upgraded.status !== 'ready') throw new Error(upgraded.message);
    dbs.push(upgraded.db);
    expect(upgraded.schemaVersion).toBe(3);
    expect(getMeta(upgraded.db, 'schema_version')).toBe('3');
    expect(readdirSync(path.join(dir, 'backups-replica')).filter((f) => /^pre-v2-.*\.db$/.test(f))).toHaveLength(1);
  });

  it('reports a database a newer build wrote as incompatible, without touching it', () => {
    const db = openSqliteDatabase(':memory:');
    dbs.push(db);
    runMigrations(db, REPLICA_MIGRATIONS, { backupDir: '', now: NOW });
    db.prepare("UPDATE meta SET value = '99' WHERE key = 'min_reader_version'").run();
    expect(runMigrations(db, REPLICA_MIGRATIONS, { backupDir: '', now: NOW })).toEqual({ status: 'incompatible', storeVersion: 2, minReaderVersion: 99, supported: 2 });
  });

  it('cannot hold a vault item type, even through a direct insert (PD-176)', () => {
    const opened = openReplicaDatabase(':memory:', { now: NOW });
    if (opened.status !== 'ready') throw new Error(opened.message);
    dbs.push(opened.db);
    for (const type of ['secure-note', 'credential', 'id-record', 'other']) {
      expect(() => opened.db.prepare("INSERT INTO items(item_id, type, title, created_at, updated_at) VALUES('v', ?, 'x', 't', 't')").run(type)).toThrow(/CHECK/);
    }
  });
  describe('version 2: bookmark type, inbox fields, bookmarks (PD-182, PD-183)', () => {
    const seedV1 = (): Db => {
      const db = openSqliteDatabase(':memory:');
      dbs.push(db);
      expect(runMigrations(db, REPLICA_MIGRATIONS.slice(0, 1), { backupDir: '', now: NOW })).toEqual({ status: 'ready', from: 0, to: 1 });
      const add = db.prepare("INSERT INTO items(item_id, type, title, needs_review, trashed_at, revision, created_at, updated_at, sync_state, base_json, conflict_of) VALUES(?, ?, ?, ?, ?, ?, 't0', ?, ?, ?, ?)");
      add.run('n1', 'note', 'Quarterly plan', 0, null, 3, 'u1', 'synced', null, null);
      add.run('f1', 'file', 'Invoice scan', 0, null, 1, 'u2', 'pending', '{"title":"x"}', null);
      add.run('r1', 'note', 'Conflict copy', 1, null, 2, '2026-12-01T00:00:00.000Z', 'synced', null, 'n1');
      add.run('r2', 'note', 'Trashed review', 1, '2026-12-02T00:00:00.000Z', 2, 'u4', 'synced', null, null);
      db.prepare("INSERT INTO item_tags(item_id, name) VALUES('n1', 'plan')").run();
      db.prepare("INSERT INTO passages(item_id, block_id, kind, text) VALUES('n1', 'b1', 'paragraph', 'budget forecast')").run();
      return db;
    };

    it('rebuilds items in place: rows, rids, sets, passages and both search indexes survive', () => {
      const db = seedV1();
      const rids = allRows<{ item_id: string; rid: number }>(db.prepare('SELECT item_id, rid FROM items ORDER BY rid'));
      expect(runMigrations(db, REPLICA_MIGRATIONS, { backupDir: path.join(tmp(), 'b'), now: NOW })).toMatchObject({ status: 'ready', from: 1, to: 2 });
      expect(allRows<{ item_id: string; rid: number }>(db.prepare('SELECT item_id, rid FROM items ORDER BY rid'))).toEqual(rids);
      const n1 = db.prepare("SELECT title, revision, sync_state, updated_at, inbox_at, inbox_reason, snoozed_until FROM items WHERE item_id = 'n1'").get();
      expect(n1).toEqual({ title: 'Quarterly plan', revision: 3, sync_state: 'synced', updated_at: 'u1', inbox_at: null, inbox_reason: null, snoozed_until: null });
      expect(db.prepare("SELECT sync_state, base_json FROM items WHERE item_id = 'f1'").get()).toEqual({ sync_state: 'pending', base_json: '{"title":"x"}' });
      expect(db.prepare("SELECT name FROM item_tags WHERE item_id = 'n1'").get()).toEqual({ name: 'plan' });
      const title = allRows<{ item_id: string }>(db.prepare('SELECT i.item_id FROM items_fts JOIN items i ON i.rid = items_fts.rowid WHERE items_fts MATCH ?'), 'quarterly');
      expect(title.map((r) => r.item_id)).toEqual(['n1']);
      expect(allRows(db.prepare("SELECT rowid FROM passages_fts WHERE passages_fts MATCH 'budget'"))).toHaveLength(1);
      // The recreated triggers keep the title index in step.
      db.prepare("UPDATE items SET title = 'Annual plan' WHERE item_id = 'n1'").run();
      expect(allRows(db.prepare("SELECT rowid FROM items_fts WHERE items_fts MATCH 'quarterly'"))).toHaveLength(0);
      expect(allRows(db.prepare("SELECT rowid FROM items_fts WHERE items_fts MATCH 'annual'"))).toHaveLength(1);
      db.prepare("DELETE FROM items WHERE item_id = 'n1'").run();
      expect(allRows(db.prepare("SELECT rowid FROM items_fts WHERE items_fts MATCH 'annual'"))).toHaveLength(0);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    });

    it('backfills the Hub inbox entry for a live needs-review item only', () => {
      const db = seedV1();
      runMigrations(db, REPLICA_MIGRATIONS, { backupDir: path.join(tmp(), 'b'), now: NOW });
      expect(db.prepare("SELECT inbox_at, inbox_reason FROM items WHERE item_id = 'r1'").get()).toEqual({ inbox_at: '2026-12-01T00:00:00.000Z', inbox_reason: 'needs-review' });
      expect(db.prepare("SELECT inbox_at, inbox_reason FROM items WHERE item_id = 'r2'").get()).toEqual({ inbox_at: null, inbox_reason: null });
    });

    it('accepts bookmarks, keeps the vault types out and guards the inbox fields', () => {
      const db = seedV1();
      runMigrations(db, REPLICA_MIGRATIONS, { backupDir: path.join(tmp(), 'b'), now: NOW });
      db.prepare("INSERT INTO items(item_id, type, title, created_at, updated_at) VALUES('b1', 'bookmark', 'A page', 't', 't')").run();
      for (const type of ['secure-note', 'credential', 'id-record']) {
        expect(() => db.prepare("INSERT INTO items(item_id, type, title, created_at, updated_at) VALUES('v', ?, 'x', 't', 't')").run(type)).toThrow(/CHECK/);
      }
      expect(() => db.prepare("UPDATE items SET inbox_reason = 'capture' WHERE item_id = 'b1'").run()).toThrow(/CHECK/);
      expect(() => db.prepare("UPDATE items SET inbox_at = 't', inbox_reason = 'bogus' WHERE item_id = 'b1'").run()).toThrow(/CHECK/);
      db.prepare("UPDATE items SET inbox_at = 't', inbox_reason = 'capture', snoozed_until = 's' WHERE item_id = 'b1'").run();
      db.prepare("INSERT INTO bookmarks(item_id, url, normalized_url, fetch_state, archive_state) VALUES('b1', 'https://a.example/x', 'https://a.example/x', 'pending', 'none')").run();
      expect(db.prepare("SELECT fetch_state, archive_state, final_url, archive_error FROM bookmarks WHERE item_id = 'b1'").get()).toEqual({ fetch_state: 'pending', archive_state: 'none', final_url: null, archive_error: null });
    });

    it('refuses a reader that only knows version 1 (minReaderVersion 2)', () => {
      const db = seedV1();
      runMigrations(db, REPLICA_MIGRATIONS, { backupDir: path.join(tmp(), 'b'), now: NOW });
      expect(getMeta(db, 'min_reader_version')).toBe('2');
    });
  });
});
