import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MigrationChecksumError, allRows, getMeta, openSqliteDatabase, runMigrations } from '@dude/sqlite-store';
import type { Db } from '@dude/sqlite-store';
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
    expect(REPLICA_DB_FILE).not.toBe('dude-device.db');
    expect(opened.schemaVersion).toBe(1);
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
    expect(second.schemaVersion).toBe(1);
    expect(second.db.prepare('SELECT title FROM items').get()).toEqual({ title: 'Kept' });
    expect(runMigrations(second.db, REPLICA_MIGRATIONS, { backupDir: path.join(dir, 'b'), now: NOW })).toEqual({ status: 'ready', from: 1, to: 1 });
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
    const next = [...REPLICA_MIGRATIONS, { version: 2, name: 'test-next', minReaderVersion: 1, sql: 'CREATE TABLE extra (x INTEGER) STRICT;' }];
    const upgraded = openReplicaDatabase(dir, { now: NOW, migrations: next });
    if (upgraded.status !== 'ready') throw new Error(upgraded.message);
    dbs.push(upgraded.db);
    expect(upgraded.schemaVersion).toBe(2);
    expect(getMeta(upgraded.db, 'schema_version')).toBe('2');
    expect(readdirSync(path.join(dir, 'backups-replica')).filter((f) => /^pre-v1-.*\.db$/.test(f))).toHaveLength(1);
  });

  it('reports a database a newer build wrote as incompatible, without touching it', () => {
    const db = openSqliteDatabase(':memory:');
    dbs.push(db);
    runMigrations(db, REPLICA_MIGRATIONS, { backupDir: '', now: NOW });
    db.prepare("UPDATE meta SET value = '99' WHERE key = 'min_reader_version'").run();
    expect(runMigrations(db, REPLICA_MIGRATIONS, { backupDir: '', now: NOW })).toEqual({ status: 'incompatible', storeVersion: 1, minReaderVersion: 99, supported: 1 });
  });

  it('cannot hold a vault item type, even through a direct insert (PD-176)', () => {
    const opened = openReplicaDatabase(':memory:', { now: NOW });
    if (opened.status !== 'ready') throw new Error(opened.message);
    dbs.push(opened.db);
    for (const type of ['secure-note', 'credential', 'id-record', 'other']) {
      expect(() => opened.db.prepare("INSERT INTO items(item_id, type, title, created_at, updated_at) VALUES('v', ?, 'x', 't', 't')").run(type)).toThrow(/CHECK/);
    }
  });
});
