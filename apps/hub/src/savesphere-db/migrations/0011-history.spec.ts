import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checksumOf, getMeta } from '@dude-devtools/sqlite-store';
import type { Db } from '@dude-devtools/sqlite-store';
import { hubPaths } from '../../config/data-dir.js';
import { openSaveSphereDb } from '../open.js';
import { SAVESPHERE_MIGRATIONS } from './index.js';
import { saveSphereMigration0011 } from './0011-history.js';

const T = '2026-12-06T00:00:00.000Z';
const LATER = '2026-12-07T00:00:00.000Z';

function openReady(migrations = SAVESPHERE_MIGRATIONS, dir = mkdtempSync(path.join(os.tmpdir(), 'ss-0011-'))): { db: Db; close: () => void; dir: string } {
  const opened = openSaveSphereDb(hubPaths(dir), { migrations });
  if (opened.status !== 'ready') throw new Error('expected ready');
  return { db: opened.store.db, close: () => opened.store.close(), dir };
}
const revisions = (db: Db, id: string): Array<{ revision: number; title: string; pinned: number; trashed: number; created_at: string }> =>
  db.prepare('SELECT revision, title, pinned, trashed, created_at FROM item_revisions WHERE item_id = ? ORDER BY revision').all(id) as never;

describe('savesphere.db migration 0011 history', () => {
  it('is registered eleventh and floors the reader at 11', () => {
    expect(SAVESPHERE_MIGRATIONS[10]).toBe(saveSphereMigration0011);
    expect(saveSphereMigration0011).toMatchObject({ version: 11, name: 'history', minReaderVersion: 11 });
  });

  it('keeps its checksum (a shipped migration is never edited)', () => {
    expect(checksumOf(saveSphereMigration0011)).toBe('cd1388d4eaca9052f7d0dc2944c08caad87619c14ea5051ca2f08a493202a539');
  });

  it('upgrades a store at version 10 (backfilling one revision per item) and an older Hub refuses it', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'ss-0011-'));
    const before = openReady(SAVESPHERE_MIGRATIONS.slice(0, 10), dir);
    before.db.prepare("INSERT INTO items(id, type, title, revision, created_at, updated_at) VALUES('a', 'note', 'Old', 4, ?, ?)").run(T, LATER);
    before.close();
    const after = openReady(SAVESPHERE_MIGRATIONS.slice(0, 11), dir);
    expect(getMeta(after.db, 'schema_version')).toBe('11');
    expect(revisions(after.db, 'a')).toEqual([{ revision: 4, title: 'Old', pinned: 0, trashed: 0, created_at: LATER }]);
    after.close();
    expect(openSaveSphereDb(hubPaths(dir), { migrations: SAVESPHERE_MIGRATIONS.slice(0, 10) }).status).toBe('incompatible');
  });

  it('records a version for the insert and for every revision bump, whoever writes it, and cascades on purge', () => {
    const { db, close } = openReady();
    db.prepare("INSERT INTO items(id, type, title, created_at, updated_at) VALUES('a', 'note', 'First', ?, ?)").run(T, T);
    db.prepare("UPDATE items SET title = 'Second', revision = revision + 1, updated_at = ? WHERE id = 'a'").run(LATER);
    db.prepare("UPDATE items SET pinned = 1, trashed_at = ?, revision = revision + 1, updated_at = ? WHERE id = 'a'").run(LATER, LATER);
    // The items service bumps the revision first and writes the fields in the next statement: the row of that revision follows.
    db.prepare("UPDATE items SET revision = revision + 1, updated_at = ? WHERE id = 'a'").run(LATER);
    db.prepare("UPDATE items SET title = 'Third' WHERE id = 'a'").run();
    // Not a revision change: no row.
    db.prepare("UPDATE items SET needs_review = 1 WHERE id = 'a'").run();
    expect(revisions(db, 'a')).toEqual([
      { revision: 1, title: 'First', pinned: 0, trashed: 0, created_at: T },
      { revision: 2, title: 'Second', pinned: 0, trashed: 0, created_at: LATER },
      { revision: 3, title: 'Second', pinned: 1, trashed: 1, created_at: LATER },
      { revision: 4, title: 'Third', pinned: 1, trashed: 1, created_at: LATER },
    ]);
    db.prepare("DELETE FROM items WHERE id = 'a'").run();
    expect(revisions(db, 'a')).toEqual([]);
    close();
  });

  it('stores settings as JSON text with a bounded key', () => {
    const { db, close } = openReady();
    db.prepare("INSERT INTO settings(key, value, updated_at) VALUES('history.tiers', '{\"keepAllDays\":90}', ?)").run(T);
    expect(() => db.prepare("INSERT INTO settings(key, value, updated_at) VALUES('bad', 'not json', ?)").run(T)).toThrow();
    expect(() => db.prepare("INSERT INTO settings(key, value, updated_at) VALUES('', '1', ?)").run(T)).toThrow();
    close();
  });
});
