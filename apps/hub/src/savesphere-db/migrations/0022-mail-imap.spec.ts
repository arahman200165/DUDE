import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checksumOf, getMeta } from '@dude-devtools/sqlite-store';
import type { Db } from '@dude-devtools/sqlite-store';
import { hubPaths } from '../../config/data-dir.js';
import { openSaveSphereDb } from '../open.js';
import { SAVESPHERE_MIGRATIONS } from './index.js';
import { saveSphereMigration0022 } from './0022-mail-imap.js';

const T = '2026-12-09T00:00:00.000Z';
const COLUMNS = 'id, account_hash, host, port, security, username, username_hint, folder, linked_at, updated_at';

function openReady(migrations = SAVESPHERE_MIGRATIONS.slice(0, 22), dir = mkdtempSync(path.join(os.tmpdir(), 'ss-0022-'))): { db: Db; close: () => void; dir: string } {
  const opened = openSaveSphereDb(hubPaths(dir), { migrations });
  if (opened.status !== 'ready') throw new Error('expected ready');
  return { db: opened.store.db, close: () => opened.store.close(), dir };
}

describe('savesphere.db migration 0022 mail-imap', () => {
  it('is registered twenty-second and floors the reader at 22', () => {
    expect(SAVESPHERE_MIGRATIONS[21]).toBe(saveSphereMigration0022);
    expect(saveSphereMigration0022).toMatchObject({ version: 22, name: 'mail-imap', minReaderVersion: 22 });
    expect(checksumOf(saveSphereMigration0022)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('upgrades an 0021 database, keeps one connection per account, closes the words and the position, has no password column, and an older Hub refuses it', () => {
    const before = openReady(SAVESPHERE_MIGRATIONS.slice(0, 21));
    before.close();

    const after = openReady(SAVESPHERE_MIGRATIONS.slice(0, 22), before.dir);
    expect(getMeta(after.db, 'schema_version')).toBe('22');
    expect(getMeta(after.db, 'min_reader_version')).toBe('22');
    const columns = (after.db.prepare('PRAGMA table_info(mail_imap_connections)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(columns.filter((c) => /pass|secret|token/i.test(c))).toEqual([]);
    const insert = after.db.prepare(`INSERT INTO mail_imap_connections(${COLUMNS}) VALUES(?, ?, ?, ?, ?, ?, 'o***', ?, ?, ?)`);
    insert.run('c1', 'a'.repeat(64), 'imap.example.test', 993, 'tls', 'owner', 'INBOX', T, T);
    expect(() => insert.run('c2', 'a'.repeat(64), 'imap.example.test', 993, 'tls', 'owner', 'INBOX', T, T)).toThrow(); // one connection per account
    expect(() => insert.run('c3', 'b'.repeat(64), 'imap.example.test', 993, 'ssl3', 'owner', 'INBOX', T, T)).toThrow(); // closed security
    expect(() => insert.run('c4', 'c'.repeat(64), 'imap.example.test', 0, 'tls', 'owner', 'INBOX', T, T)).toThrow(); // a real port
    expect(() => insert.run('c5', 'd'.repeat(64), 'imap.example.test', 70000, 'tls', 'owner', 'INBOX', T, T)).toThrow();
    expect(() => after.db.prepare("UPDATE mail_imap_connections SET state = 'weird' WHERE id = 'c1'").run()).toThrow();
    expect(() => after.db.prepare("UPDATE mail_imap_connections SET last_error = '* NO [AUTHENTICATIONFAILED] bad password' WHERE id = 'c1'").run()).toThrow(); // never server text
    expect(() => after.db.prepare("UPDATE mail_imap_connections SET walk = 'sideways' WHERE id = 'c1'").run()).toThrow();
    expect(() => after.db.prepare("UPDATE mail_imap_connections SET last_uid = -1 WHERE id = 'c1'").run()).toThrow();
    expect(() => after.db.prepare("UPDATE mail_imap_connections SET uidvalidity = 4294967296 WHERE id = 'c1'").run()).toThrow();
    after.db.prepare("UPDATE mail_imap_connections SET uidvalidity = 4294967295, last_uid = 4294967295 WHERE id = 'c1'").run();
    expect(after.db.prepare("SELECT enabled, state, failures, walk, last_uid, allow_self_signed FROM mail_imap_connections WHERE id = 'c1'").get()).toEqual({ enabled: 1, state: 'never-polled', failures: 0, walk: 'initial', last_uid: 4294967295, allow_self_signed: 0 });
    after.close();
    expect(openSaveSphereDb(hubPaths(before.dir), { migrations: SAVESPHERE_MIGRATIONS.slice(0, 21) }).status).toBe('incompatible');
  });
});
