import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checksumOf, getMeta } from '@dude-devtools/sqlite-store';
import type { Db } from '@dude-devtools/sqlite-store';
import { hubPaths } from '../../config/data-dir.js';
import { openSaveSphereDb } from '../open.js';
import { SAVESPHERE_MIGRATIONS } from './index.js';
import { saveSphereMigration0017 } from './0017-archive-error.js';

const T = '2026-12-07T00:00:00.000Z';

function openReady(migrations = SAVESPHERE_MIGRATIONS, dir = mkdtempSync(path.join(os.tmpdir(), 'ss-0017-'))): { db: Db; close: () => void; dir: string } {
  const opened = openSaveSphereDb(hubPaths(dir), { migrations });
  if (opened.status !== 'ready') throw new Error('expected ready');
  return { db: opened.store.db, close: () => opened.store.close(), dir };
}

describe('savesphere.db migration 0017 archive-error', () => {
  it('is registered seventeenth and floors the reader at 17', () => {
    expect(SAVESPHERE_MIGRATIONS[16]).toBe(saveSphereMigration0017);
    expect(saveSphereMigration0017).toMatchObject({ version: 17, name: 'archive-error', minReaderVersion: 17 });
    expect(checksumOf(saveSphereMigration0017)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('upgrades a store at version 16 without touching its bookmarks, and an older Hub refuses the upgraded database', () => {
    const before = openReady(SAVESPHERE_MIGRATIONS.slice(0, 16));
    expect(getMeta(before.db, 'schema_version')).toBe('16');
    before.db.prepare('INSERT INTO items(id, type, title, created_at, updated_at) VALUES(?, ?, ?, ?, ?)').run('i1', 'bookmark', 't', T, T);
    before.db.prepare("INSERT INTO bookmarks(item_id, url, normalized_url, archive_state) VALUES('i1', 'https://vimeo.com/1', 'https://vimeo.com/1', 'failed')").run();
    before.close();
    const after = openReady(SAVESPHERE_MIGRATIONS.slice(0, 17), before.dir);
    expect(getMeta(after.db, 'schema_version')).toBe('17');
    expect(getMeta(after.db, 'min_reader_version')).toBe('17');
    expect(after.db.prepare('SELECT archive_state, archive_error FROM bookmarks WHERE item_id = ?').get('i1')).toEqual({ archive_state: 'failed', archive_error: null });
    after.close();
    expect(openSaveSphereDb(hubPaths(before.dir), { migrations: SAVESPHERE_MIGRATIONS.slice(0, 16) }).status).toBe('incompatible');
  });

  it('stores a closed code of at most 64 characters, defaults to NULL, and keeps the archive-state CHECK', () => {
    const { db, close } = openReady();
    db.prepare('INSERT INTO items(id, type, title, created_at, updated_at) VALUES(?, ?, ?, ?, ?)').run('i1', 'bookmark', 't', T, T);
    db.prepare("INSERT INTO bookmarks(item_id, url, normalized_url) VALUES('i1', 'https://vimeo.com/1', 'https://vimeo.com/1')").run();
    expect(db.prepare('SELECT archive_state, archive_error FROM bookmarks').get()).toEqual({ archive_state: 'none', archive_error: null });
    db.prepare("UPDATE bookmarks SET archive_state = 'refused', archive_error = 'needs-yt-dlp'").run();
    expect(db.prepare('SELECT archive_error FROM bookmarks').get()).toEqual({ archive_error: 'needs-yt-dlp' });
    expect(() => db.prepare('UPDATE bookmarks SET archive_error = ?').run('x'.repeat(65))).toThrow();
    expect(() => db.prepare("UPDATE bookmarks SET archive_state = 'queued'").run()).toThrow();
    close();
  });
});
