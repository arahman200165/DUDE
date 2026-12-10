import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checksumOf, getMeta } from '@dude-devtools/sqlite-store';
import type { Db } from '@dude-devtools/sqlite-store';
import { hubPaths } from '../../config/data-dir.js';
import { openSaveSphereDb } from '../open.js';
import { SAVESPHERE_MIGRATIONS } from './index.js';
import { saveSphereMigration0014 } from './0014-import.js';

const T = '2026-12-06T00:00:00.000Z';

function openReady(migrations = SAVESPHERE_MIGRATIONS, dir = mkdtempSync(path.join(os.tmpdir(), 'ss-0014-'))): { db: Db; close: () => void } {
  const opened = openSaveSphereDb(hubPaths(dir), { migrations });
  if (opened.status !== 'ready') throw new Error('expected ready');
  return { db: opened.store.db, close: () => opened.store.close() };
}

describe('savesphere.db migration 0014 import', () => {
  it('is registered fourteenth and floors the reader at 14', () => {
    expect(SAVESPHERE_MIGRATIONS[13]).toBe(saveSphereMigration0014);
    expect(saveSphereMigration0014).toMatchObject({ version: 14, name: 'import', minReaderVersion: 14 });
  });

  it('keeps its checksum (a shipped migration is never edited)', () => {
    expect(checksumOf(saveSphereMigration0014)).toBe('c2b5b3faa55bc462d5accdac962ce39a11d2d9dfd882ebbaf44a93b7b1b45dea');
  });

  it('upgrades a store at version 13 and an older Hub refuses the upgraded database', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'ss-0014-'));
    const before = openReady(SAVESPHERE_MIGRATIONS.slice(0, 13), dir);
    expect(getMeta(before.db, 'schema_version')).toBe('13');
    before.close();
    const after = openReady(SAVESPHERE_MIGRATIONS.slice(0, 14), dir);
    expect(getMeta(after.db, 'schema_version')).toBe('14');
    expect(getMeta(after.db, 'min_reader_version')).toBe('14');
    after.close();
    expect(openSaveSphereDb(hubPaths(dir), { migrations: SAVESPHERE_MIGRATIONS.slice(0, 13) }).status).toBe('incompatible');
  });

  it('holds closed statuses and modes and no negative count, and names no secret column', () => {
    const { db, close } = openReady();
    const insert = (id: string, status: string, over: { mode?: string; vault?: number; items?: number; error?: string } = {}): void => {
      db.prepare('INSERT INTO import_jobs(id, created_at, status, mode, with_secrets, items, error) VALUES(?, ?, ?, ?, ?, ?, ?)')
        .run(id, T, status, over.mode ?? 'into-empty', over.vault ?? 0, over.items ?? 0, over.error ?? null);
    };
    expect(() => insert('a', 'running')).not.toThrow();
    expect(() => insert('a', 'running')).toThrow();
    expect(() => insert('b', 'done')).toThrow();
    expect(() => insert('c', 'complete', { mode: 'overwrite' })).toThrow();
    expect(() => insert('d', 'complete', { vault: 2 })).toThrow();
    expect(() => insert('e', 'complete', { items: -1 })).toThrow();
    expect(() => insert('f', 'failed', { error: 'x'.repeat(65) })).toThrow();
    expect(() => insert('g', 'failed', { mode: 'merge-as-copies', error: 'part-damaged' })).not.toThrow();
    close();
  });
});
