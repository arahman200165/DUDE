import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checksumOf, getMeta } from '@dude-devtools/sqlite-store';
import type { Db } from '@dude-devtools/sqlite-store';
import { hubPaths } from '../../config/data-dir.js';
import { openSaveSphereDb } from '../open.js';
import { SAVESPHERE_MIGRATIONS } from './index.js';
import { saveSphereMigration0018 } from './0018-inbox-replica.js';

const T = '2026-12-07T00:00:00.000Z';
const LATER = '2026-12-07T01:00:00.000Z';

function openReady(migrations = SAVESPHERE_MIGRATIONS.slice(0, 18), dir = mkdtempSync(path.join(os.tmpdir(), 'ss-0018-'))): { db: Db; close: () => void; dir: string } {
  const opened = openSaveSphereDb(hubPaths(dir), { migrations });
  if (opened.status !== 'ready') throw new Error('expected ready');
  return { db: opened.store.db, close: () => opened.store.close(), dir };
}

describe('savesphere.db migration 0018 inbox-replica', () => {
  it('is registered eighteenth and floors the reader at 18', () => {
    expect(SAVESPHERE_MIGRATIONS[17]).toBe(saveSphereMigration0018);
    expect(saveSphereMigration0018).toMatchObject({ version: 18, name: 'inbox-replica', minReaderVersion: 18 });
    expect(checksumOf(saveSphereMigration0018)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('feeds every existing bookmark once, puts a trashed deleted-edit item in the inbox and leaves the rest alone, and an older Hub refuses the upgraded database', () => {
    const before = openReady(SAVESPHERE_MIGRATIONS.slice(0, 17));
    const insert = before.db.prepare('INSERT INTO items(id, type, title, created_at, updated_at, revision) VALUES(?, ?, ?, ?, ?, ?)');
    insert.run('b1', 'bookmark', 'fetched', T, T, 3);
    insert.run('b2', 'bookmark', 'unfetched', T, LATER, 1);
    insert.run('n1', 'note', 'plain', T, T, 1);
    before.db.prepare("INSERT INTO bookmarks(item_id, url, normalized_url, fetched_at) VALUES('b1', 'https://a.test/', 'https://a.test/', ?)").run(LATER);
    before.db.prepare("INSERT INTO bookmarks(item_id, url, normalized_url) VALUES('b2', 'https://b.test/', 'https://b.test/')").run();
    before.db.prepare("INSERT INTO items(id, type, title, created_at, updated_at, trashed_at, deleted_edit, needs_review) VALUES('d1', 'note', 'edited after delete', ?, ?, ?, 1, 1)").run(T, LATER, LATER);
    before.db.prepare("INSERT INTO items(id, type, title, created_at, updated_at, trashed_at) VALUES('t1', 'note', 'just trashed', ?, ?, ?)").run(T, T, T);
    before.close();

    const after = openReady(SAVESPHERE_MIGRATIONS.slice(0, 18), before.dir);
    expect(getMeta(after.db, 'schema_version')).toBe('18');
    expect(getMeta(after.db, 'min_reader_version')).toBe('18');
    expect(after.db.prepare("SELECT entity_id, op, revision, at, device_id FROM change_feed WHERE entity_kind = 'bookmark' ORDER BY seq").all()).toEqual([
      { entity_id: 'b1', op: 'upsert', revision: 3, at: LATER, device_id: null },
      { entity_id: 'b2', op: 'upsert', revision: 1, at: LATER, device_id: null },
    ]);
    expect(after.db.prepare('SELECT id, inbox_at, inbox_reason FROM items WHERE inbox_at IS NOT NULL').all()).toEqual([{ id: 'd1', inbox_at: LATER, inbox_reason: 'needs-review' }]);
    // The index serves the trashed deleted-edit item the live-only index of 0015 cannot.
    const plan = after.db.prepare('EXPLAIN QUERY PLAN SELECT id FROM items WHERE inbox_at IS NOT NULL ORDER BY inbox_at DESC, id DESC').all() as unknown as { detail: string }[];
    expect(plan.map((row) => row.detail).join(' ')).toContain('idx_items_inbox_all');
    after.close();
    expect(openSaveSphereDb(hubPaths(before.dir), { migrations: SAVESPHERE_MIGRATIONS.slice(0, 17) }).status).toBe('incompatible');
  });
});
