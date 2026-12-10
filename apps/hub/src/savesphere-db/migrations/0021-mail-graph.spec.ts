import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checksumOf, getMeta } from '@dude-devtools/sqlite-store';
import type { Db } from '@dude-devtools/sqlite-store';
import { hubPaths } from '../../config/data-dir.js';
import { openSaveSphereDb } from '../open.js';
import { SAVESPHERE_MIGRATIONS } from './index.js';
import { saveSphereMigration0021 } from './0021-mail-graph.js';

const T = '2026-12-08T00:00:00.000Z';
const HASH = 'a'.repeat(64);
const COLUMNS = 'id, account_hash, account_hint, account_kind, tenant_id, authority, client_id, folder_id, category, linked_at, updated_at';

function openReady(migrations = SAVESPHERE_MIGRATIONS.slice(0, 21), dir = mkdtempSync(path.join(os.tmpdir(), 'ss-0021-'))): { db: Db; close: () => void; dir: string } {
  const opened = openSaveSphereDb(hubPaths(dir), { migrations });
  if (opened.status !== 'ready') throw new Error('expected ready');
  return { db: opened.store.db, close: () => opened.store.close(), dir };
}

describe('savesphere.db migration 0021 mail-graph', () => {
  it('is registered twenty-first and floors the reader at 21', () => {
    expect(SAVESPHERE_MIGRATIONS[20]).toBe(saveSphereMigration0021);
    expect(saveSphereMigration0021).toMatchObject({ version: 21, name: 'mail-graph', minReaderVersion: 21 });
    expect(checksumOf(saveSphereMigration0021)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('upgrades an 0020 database, keeps one connection per account, closes the words, needs a watch and never allows Teams on a personal account, and an older Hub refuses it', () => {
    const before = openReady(SAVESPHERE_MIGRATIONS.slice(0, 20));
    before.close();

    const after = openReady(SAVESPHERE_MIGRATIONS.slice(0, 21), before.dir);
    expect(getMeta(after.db, 'schema_version')).toBe('21');
    expect(getMeta(after.db, 'min_reader_version')).toBe('21');
    const insert = after.db.prepare(`INSERT INTO mail_graph_connections(${COLUMNS}) VALUES(?, ?, 'a***@outlook.test', ?, ?, ?, ?, ?, ?, ?, ?)`);
    insert.run('c1', HASH, 'work', 'tenant-1', 'organizations', 'client-id-0001', 'inbox', null, T, T);
    expect(() => insert.run('c2', HASH, 'work', 'tenant-1', 'organizations', 'client-id-0001', 'inbox', null, T, T)).toThrow(); // one connection per account
    expect(() => insert.run('c3', 'b'.repeat(64), 'work', 'tenant-1', 'sideways', 'client-id-0001', 'inbox', null, T, T)).toThrow(); // closed authority
    expect(() => insert.run('c4', 'c'.repeat(64), 'robot', 'tenant-1', 'common', 'client-id-0001', 'inbox', null, T, T)).toThrow(); // closed kind
    expect(() => insert.run('c5', 'd'.repeat(64), 'work', 'tenant-1', 'common', 'client-id-0001', null, null, T, T)).toThrow(); // a watch is required
    insert.run('c6', 'e'.repeat(64), 'personal', '9188040d-6c67-4c5b-b112-36a304b66dad', 'consumers', 'client-id-0001', null, 'Read later', T, T);
    expect(() => after.db.prepare("UPDATE mail_graph_connections SET teams = 1, chat_scope = 1 WHERE id = 'c6'").run()).toThrow(); // personal: never Teams
    expect(() => after.db.prepare("UPDATE mail_graph_connections SET teams = 1 WHERE id = 'c1'").run()).toThrow(); // work, but no Chat.Read consent
    after.db.prepare("UPDATE mail_graph_connections SET teams = 1, chat_scope = 1 WHERE id = 'c1'").run();
    expect(() => after.db.prepare("UPDATE mail_graph_connections SET state = 'weird' WHERE id = 'c1'").run()).toThrow();
    expect(() => after.db.prepare("UPDATE mail_graph_connections SET last_error = 'a message with an address' WHERE id = 'c1'").run()).toThrow();
    expect(() => after.db.prepare("UPDATE mail_graph_connections SET teams_error = 'whatever Microsoft said' WHERE id = 'c1'").run()).toThrow();
    expect(after.db.prepare("SELECT enabled, state, failures, employer_ack FROM mail_graph_connections WHERE id = 'c6'").get()).toEqual({ enabled: 1, state: 'never-polled', failures: 0, employer_ack: 0 });
    after.close();
    expect(openSaveSphereDb(hubPaths(before.dir), { migrations: SAVESPHERE_MIGRATIONS.slice(0, 20) }).status).toBe('incompatible');
  });
});
