import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checksumOf, getMeta } from '@dude-devtools/sqlite-store';
import type { Db } from '@dude-devtools/sqlite-store';
import { hubPaths } from '../../config/data-dir.js';
import { openSaveSphereDb } from '../open.js';
import { SAVESPHERE_MIGRATIONS } from './index.js';
import { saveSphereMigration0019 } from './0019-mail-threads.js';

const T = '2026-12-08T00:00:00.000Z';

function openReady(migrations = SAVESPHERE_MIGRATIONS.slice(0, 19), dir = mkdtempSync(path.join(os.tmpdir(), 'ss-0019-'))): { db: Db; close: () => void; dir: string } {
  const opened = openSaveSphereDb(hubPaths(dir), { migrations });
  if (opened.status !== 'ready') throw new Error('expected ready');
  return { db: opened.store.db, close: () => opened.store.close(), dir };
}

describe('savesphere.db migration 0019 mail-threads', () => {
  it('is registered nineteenth and floors the reader at 19', () => {
    expect(SAVESPHERE_MIGRATIONS[18]).toBe(saveSphereMigration0019);
    expect(saveSphereMigration0019).toMatchObject({ version: 19, name: 'mail-threads', minReaderVersion: 19 });
    expect(checksumOf(saveSphereMigration0019)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('upgrades an 0018 database, makes the Message-ID unique, cascades both tables from the item, and an older Hub refuses the upgraded database', () => {
    const before = openReady(SAVESPHERE_MIGRATIONS.slice(0, 18));
    before.db.prepare("INSERT INTO items(id, type, title, created_at, updated_at) VALUES('n1', 'note', 'thread', ?, ?)").run(T, T);
    before.close();

    const after = openReady(SAVESPHERE_MIGRATIONS.slice(0, 19), before.dir);
    expect(getMeta(after.db, 'schema_version')).toBe('19');
    expect(getMeta(after.db, 'min_reader_version')).toBe('19');
    after.db.prepare("INSERT INTO mail_threads(thread_key, item_id, last_message_id, updated_at) VALUES('root@x.test', 'n1', 'm2@x.test', ?)").run(T);
    const insert = after.db.prepare("INSERT INTO mail_messages(message_id, thread_key, item_id, created_at) VALUES(?, 'root@x.test', 'n1', ?)");
    insert.run('root@x.test', T);
    expect(() => insert.run('root@x.test', T)).toThrow(); // the Message-ID is the dedupe key
    expect(() => after.db.prepare("INSERT INTO mail_threads(thread_key, item_id, last_message_id, updated_at) VALUES('', 'n1', 'm@x', ?)").run(T)).toThrow();
    expect(() => after.db.prepare("INSERT INTO mail_messages(message_id, thread_key, item_id, created_at) VALUES('m@x', 'k', 'no-such-item', ?)").run(T)).toThrow(); // foreign key
    after.db.prepare("DELETE FROM items WHERE id = 'n1'").run();
    expect((after.db.prepare('SELECT COUNT(*) AS n FROM mail_threads').get() as { n: number }).n).toBe(0);
    expect((after.db.prepare('SELECT COUNT(*) AS n FROM mail_messages').get() as { n: number }).n).toBe(0);
    after.close();
    expect(openSaveSphereDb(hubPaths(before.dir), { migrations: SAVESPHERE_MIGRATIONS.slice(0, 18) }).status).toBe('incompatible');
  });
});
