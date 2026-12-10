import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checksumOf, getMeta } from '@dude-devtools/sqlite-store';
import type { Db } from '@dude-devtools/sqlite-store';
import { hubPaths } from '../../config/data-dir.js';
import { openSaveSphereDb } from '../open.js';
import { SAVESPHERE_MIGRATIONS } from './index.js';
import { saveSphereMigration0013 } from './0013-export.js';

const T = '2026-12-06T00:00:00.000Z';

function openReady(migrations = SAVESPHERE_MIGRATIONS, dir = mkdtempSync(path.join(os.tmpdir(), 'ss-0013-'))): { db: Db; close: () => void } {
  const opened = openSaveSphereDb(hubPaths(dir), { migrations });
  if (opened.status !== 'ready') throw new Error('expected ready');
  return { db: opened.store.db, close: () => opened.store.close() };
}

describe('savesphere.db migration 0013 export', () => {
  it('is registered thirteenth and floors the reader at 13', () => {
    expect(SAVESPHERE_MIGRATIONS[12]).toBe(saveSphereMigration0013);
    expect(saveSphereMigration0013).toMatchObject({ version: 13, name: 'export', minReaderVersion: 13 });
  });

  it('keeps its checksum (a shipped migration is never edited)', () => {
    expect(checksumOf(saveSphereMigration0013)).toBe('b146f0e1be7ef91b582b20e8302f5bb74c776a9b13a1f45943823654f9cdfb14');
  });

  it('upgrades a store at version 12 and an older Hub refuses the upgraded database', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'ss-0013-'));
    const before = openReady(SAVESPHERE_MIGRATIONS.slice(0, 12), dir);
    expect(getMeta(before.db, 'schema_version')).toBe('12');
    before.close();
    const after = openReady(SAVESPHERE_MIGRATIONS.slice(0, 13), dir);
    expect(getMeta(after.db, 'schema_version')).toBe('13');
    expect(getMeta(after.db, 'min_reader_version')).toBe('13');
    after.close();
    expect(openSaveSphereDb(hubPaths(dir), { migrations: SAVESPHERE_MIGRATIONS.slice(0, 12) }).status).toBe('incompatible');
  });

  it('holds closed statuses, a 64-character hash and no negative count', () => {
    const { db, close } = openReady();
    const insert = (id: string, status: string, over: { vault?: number; items?: number; sha?: string; file?: string } = {}): void => {
      db.prepare('INSERT INTO export_jobs(id, created_at, status, with_secrets, items, sha256, file) VALUES(?, ?, ?, ?, ?, ?, ?)')
        .run(id, T, status, over.vault ?? 0, over.items ?? 0, over.sha ?? null, over.file ?? null);
    };
    expect(() => insert('a', 'running')).not.toThrow();
    expect(() => insert('a', 'running')).toThrow();
    expect(() => insert('b', 'done')).toThrow();
    expect(() => insert('c', 'complete', { vault: 2 })).toThrow();
    expect(() => insert('d', 'complete', { items: -1 })).toThrow();
    expect(() => insert('e', 'complete', { sha: 'abc' })).toThrow();
    expect(() => insert('f', 'complete', { sha: 'a'.repeat(64), file: 'dude-savesphere.tar.gz', vault: 1 })).not.toThrow();
    close();
  });
});
