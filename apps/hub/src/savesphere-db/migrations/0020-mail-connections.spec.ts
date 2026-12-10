import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checksumOf, getMeta } from '@dude-devtools/sqlite-store';
import type { Db } from '@dude-devtools/sqlite-store';
import { hubPaths } from '../../config/data-dir.js';
import { openSaveSphereDb } from '../open.js';
import { SAVESPHERE_MIGRATIONS } from './index.js';
import { saveSphereMigration0020 } from './0020-mail-connections.js';

const T = '2026-12-08T00:00:00.000Z';
const HASH = 'a'.repeat(64);

function openReady(migrations = SAVESPHERE_MIGRATIONS.slice(0, 20), dir = mkdtempSync(path.join(os.tmpdir(), 'ss-0020-'))): { db: Db; close: () => void; dir: string } {
  const opened = openSaveSphereDb(hubPaths(dir), { migrations });
  if (opened.status !== 'ready') throw new Error('expected ready');
  return { db: opened.store.db, close: () => opened.store.close(), dir };
}

describe('savesphere.db migration 0020 mail-connections', () => {
  it('is registered twentieth and floors the reader at 20', () => {
    expect(SAVESPHERE_MIGRATIONS[19]).toBe(saveSphereMigration0020);
    expect(saveSphereMigration0020).toMatchObject({ version: 20, name: 'mail-connections', minReaderVersion: 20 });
    expect(checksumOf(saveSphereMigration0020)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('upgrades an 0019 database, keeps one connection per provider and account, closes the state words, cascades the thread rows, and an older Hub refuses the upgraded database', () => {
    const before = openReady(SAVESPHERE_MIGRATIONS.slice(0, 19));
    before.close();

    const after = openReady(SAVESPHERE_MIGRATIONS.slice(0, 20), before.dir);
    expect(getMeta(after.db, 'schema_version')).toBe('20');
    expect(getMeta(after.db, 'min_reader_version')).toBe('20');
    const insert = after.db.prepare("INSERT INTO mail_connections(id, provider, account_hash, account_hint, label_name, linked_at, updated_at) VALUES(?, 'gmail', ?, 'a***@example.test', 'SaveSphere', ?, ?)");
    insert.run('c1', HASH, T, T);
    expect(() => insert.run('c2', HASH, T, T)).toThrow(); // one connection per account
    expect(() => after.db.prepare("INSERT INTO mail_connections(id, provider, account_hash, account_hint, label_name, linked_at, updated_at) VALUES('c3', 'imap', ?, 'x', 'L', ?, ?)").run('b'.repeat(64), T, T)).toThrow();
    expect(() => after.db.prepare("UPDATE mail_connections SET state = 'weird' WHERE id = 'c1'").run()).toThrow();
    expect(() => after.db.prepare("UPDATE mail_connections SET last_error = 'a message with an address' WHERE id = 'c1'").run()).toThrow();
    expect(after.db.prepare("SELECT enabled, state, failures FROM mail_connections WHERE id = 'c1'").get()).toEqual({ enabled: 1, state: 'never-polled', failures: 0 });
    after.db.prepare("INSERT INTO mail_gmail_threads(connection_id, thread_id, seen_at) VALUES('c1', 't1', ?)").run(T);
    expect(() => after.db.prepare("INSERT INTO mail_gmail_threads(connection_id, thread_id, seen_at) VALUES('nope', 't1', ?)").run(T)).toThrow(); // foreign key
    after.db.prepare("DELETE FROM mail_connections WHERE id = 'c1'").run();
    expect((after.db.prepare('SELECT COUNT(*) AS n FROM mail_gmail_threads').get() as { n: number }).n).toBe(0);
    after.close();
    expect(openSaveSphereDb(hubPaths(before.dir), { migrations: SAVESPHERE_MIGRATIONS.slice(0, 19) }).status).toBe('incompatible');
  });
});
