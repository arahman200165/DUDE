import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checksumOf, getMeta } from '@dude-devtools/sqlite-store';
import type { Db } from '@dude-devtools/sqlite-store';
import { hubPaths } from '../../config/data-dir.js';
import { openSaveSphereDb } from '../open.js';
import { SAVESPHERE_MIGRATIONS } from './index.js';
import { saveSphereMigration0023 } from './0023-capture-versions.js';

const T = '2026-12-09T00:00:00.000Z';

function openReady(migrations = SAVESPHERE_MIGRATIONS.slice(0, 23), dir = mkdtempSync(path.join(os.tmpdir(), 'ss-0023-'))): { db: Db; close: () => void; dir: string } {
  const opened = openSaveSphereDb(hubPaths(dir), { migrations });
  if (opened.status !== 'ready') throw new Error('expected ready');
  return { db: opened.store.db, close: () => opened.store.close(), dir };
}

describe('savesphere.db migration 0023 capture-versions', () => {
  it('is registered twenty-third and floors the reader at 23', () => {
    expect(SAVESPHERE_MIGRATIONS[22]).toBe(saveSphereMigration0023);
    expect(saveSphereMigration0023).toMatchObject({ version: 23, name: 'capture-versions', minReaderVersion: 23 });
    expect(checksumOf(saveSphereMigration0023)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('upgrades an 0022 database, keys one item per version key, cascades from the item, and an older Hub refuses it', () => {
    const before = openReady(SAVESPHERE_MIGRATIONS.slice(0, 22));
    before.close();

    const after = openReady(SAVESPHERE_MIGRATIONS.slice(0, 23), before.dir);
    expect(getMeta(after.db, 'schema_version')).toBe('23');
    expect(getMeta(after.db, 'min_reader_version')).toBe('23');
    const columns = (after.db.prepare('PRAGMA table_info(capture_versions)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(columns).toEqual(['version_key', 'item_id', 'created_at']);

    after.db.prepare("INSERT INTO items(id, type, title, created_at, updated_at) VALUES('i1', 'note', 'n', ?, ?)").run(T, T);
    const insert = after.db.prepare('INSERT INTO capture_versions(version_key, item_id, created_at) VALUES(?, ?, ?)');
    insert.run('a'.repeat(64), 'i1', T);
    expect(() => insert.run('a'.repeat(64), 'i1', T)).toThrow(); // one row per key
    expect(() => insert.run('b'.repeat(63), 'i1', T)).toThrow(); // exactly 64 characters
    expect(() => insert.run('c'.repeat(64), 'missing', T)).toThrow(); // a real item
    after.db.prepare('INSERT OR REPLACE INTO capture_versions(version_key, item_id, created_at) VALUES(?, ?, ?)').run('a'.repeat(64), 'i1', T);
    expect(after.db.prepare('SELECT COUNT(*) AS n FROM capture_versions').get()).toEqual({ n: 1 });
    after.db.prepare("DELETE FROM items WHERE id = 'i1'").run();
    expect(after.db.prepare('SELECT COUNT(*) AS n FROM capture_versions').get()).toEqual({ n: 0 });
    after.close();
    expect(openSaveSphereDb(hubPaths(before.dir), { migrations: SAVESPHERE_MIGRATIONS.slice(0, 22) }).status).toBe('incompatible');
  });
});
