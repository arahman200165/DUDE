import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checksumOf, getMeta } from '@dude-devtools/sqlite-store';
import type { Db } from '@dude-devtools/sqlite-store';
import { hubPaths } from '../../config/data-dir.js';
import { openSaveSphereDb } from '../open.js';
import { SAVESPHERE_MIGRATIONS } from './index.js';
import { saveSphereMigration0024 } from './0024-import-framework.js';

const T = '2026-12-09T00:00:00.000Z';
const H = 'a'.repeat(64);

function openReady(migrations = SAVESPHERE_MIGRATIONS.slice(0, 24), dir = mkdtempSync(path.join(os.tmpdir(), 'ss-0024-'))): { db: Db; close: () => void; dir: string } {
  const opened = openSaveSphereDb(hubPaths(dir), { migrations });
  if (opened.status !== 'ready') throw new Error('expected ready');
  return { db: opened.store.db, close: () => opened.store.close(), dir };
}

const runRow = (db: Db, id: string, state = 'staged'): void => {
  db.prepare('INSERT INTO import_runs(id, source_kind, state, created_at, updated_at) VALUES(?, ?, ?, ?, ?)').run(id, 'test-source', state, T, T);
};
const staged = (db: Db, runId: string, ordinal: number, sourceId: string): void => {
  db.prepare("INSERT INTO import_staged_items(run_id, ordinal, source_id, item_type, title, content_hash) VALUES(?, ?, ?, 'note', 't', ?)").run(runId, ordinal, sourceId, H);
};

describe('savesphere.db migration 0024 import-framework', () => {
  it('is registered twenty-fourth and floors the reader at 24', () => {
    expect(SAVESPHERE_MIGRATIONS[23]).toBe(saveSphereMigration0024);
    expect(saveSphereMigration0024).toMatchObject({ version: 24, name: 'import-framework', minReaderVersion: 24 });
    expect(checksumOf(saveSphereMigration0024)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('upgrades an 0023 database and an older Hub refuses it', () => {
    const before = openReady(SAVESPHERE_MIGRATIONS.slice(0, 23));
    before.close();
    const after = openReady(SAVESPHERE_MIGRATIONS.slice(0, 24), before.dir);
    expect(getMeta(after.db, 'schema_version')).toBe('24');
    expect(getMeta(after.db, 'min_reader_version')).toBe('24');
    const tables = (after.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'import_%' ORDER BY name").all() as Array<{ name: string }>).map((t) => t.name);
    expect(tables).toEqual(['import_jobs', 'import_runs', 'import_sources', 'import_staged_items']);
    after.close();
    expect(openSaveSphereDb(hubPaths(before.dir), { migrations: SAVESPHERE_MIGRATIONS.slice(0, 23) }).status).toBe('incompatible');
  });

  it('closes the run states, keeps staged items unique per run and cascades them from the run', () => {
    const { db, close } = openReady();
    expect(() => runRow(db, 'bad', 'running')).toThrow();
    runRow(db, 'r1');
    staged(db, 'r1', 0, 's1');
    expect(() => staged(db, 'r1', 0, 's2')).toThrow(); // one row per ordinal
    expect(() => staged(db, 'r1', 1, 's1')).toThrow(); // one row per source id
    expect(() => staged(db, 'missing', 0, 's1')).toThrow(); // a real run
    expect(() => db.prepare("INSERT INTO import_staged_items(run_id, ordinal, source_id, item_type, title, content_hash) VALUES('r1', 5, 'x', 'vault', 't', ?)").run(H)).toThrow();
    expect(() => db.prepare("INSERT INTO import_staged_items(run_id, ordinal, source_id, item_type, title, content_hash, state) VALUES('r1', 6, 'y', 'note', 't', ?, 'done')").run(H)).toThrow();
    expect(() => db.prepare("INSERT INTO import_staged_items(run_id, ordinal, source_id, item_type, title, content_hash) VALUES('r1', 7, 'z', 'note', 't', 'short')").run()).toThrow();
    db.prepare("DELETE FROM import_runs WHERE id = 'r1'").run();
    expect(db.prepare('SELECT COUNT(*) AS n FROM import_staged_items').get()).toEqual({ n: 0 });
    close();
  });

  it('keys the idempotency memory by source kind and source id and cascades it from the item', () => {
    const { db, close } = openReady();
    db.prepare("INSERT INTO items(id, type, title, created_at, updated_at) VALUES('i1', 'note', 'n', ?, ?)").run(T, T);
    const insert = db.prepare('INSERT INTO import_sources(source_kind, source_id, item_id, content_hash, run_id, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?)');
    insert.run('test-source', 's1', 'i1', H, 'r1', T, T);
    expect(() => insert.run('test-source', 's1', 'i1', H, 'r1', T, T)).toThrow();
    insert.run('other-source', 's1', 'i1', H, 'r1', T, T);
    expect(() => insert.run('test-source', 's2', 'missing', H, 'r1', T, T)).toThrow();
    expect(() => insert.run('test-source', 's3', 'i1', 'short', 'r1', T, T)).toThrow();
    db.prepare("DELETE FROM items WHERE id = 'i1'").run();
    expect(db.prepare('SELECT COUNT(*) AS n FROM import_sources').get()).toEqual({ n: 0 });
    close();
  });

  it('forgets the collection and the report note of a run when they are purged, keeping the run', () => {
    const { db, close } = openReady();
    db.prepare("INSERT INTO collections(id, name, created_at, updated_at) VALUES('c1', 'Import', ?, ?)").run(T, T);
    db.prepare("INSERT INTO items(id, type, title, created_at, updated_at) VALUES('i1', 'note', 'n', ?, ?)").run(T, T);
    runRow(db, 'r1', 'committed');
    db.prepare("UPDATE import_runs SET collection_id = 'c1', report_item_id = 'i1' WHERE id = 'r1'").run();
    db.prepare("DELETE FROM collections WHERE id = 'c1'").run();
    db.prepare("DELETE FROM items WHERE id = 'i1'").run();
    expect(db.prepare("SELECT collection_id, report_item_id FROM import_runs WHERE id = 'r1'").get()).toEqual({ collection_id: null, report_item_id: null });
    close();
  });
});
