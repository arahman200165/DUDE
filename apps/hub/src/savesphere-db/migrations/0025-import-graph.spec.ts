import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checksumOf, getMeta } from '@dude-devtools/sqlite-store';
import type { Db } from '@dude-devtools/sqlite-store';
import { hubPaths } from '../../config/data-dir.js';
import { openSaveSphereDb } from '../open.js';
import { SAVESPHERE_MIGRATIONS } from './index.js';
import { saveSphereMigration0025 } from './0025-import-graph.js';

const T = '2026-12-09T00:00:00.000Z';

function openReady(migrations = SAVESPHERE_MIGRATIONS, dir = mkdtempSync(path.join(os.tmpdir(), 'ss-0025-'))): { db: Db; close: () => void; dir: string } {
  const opened = openSaveSphereDb(hubPaths(dir), { migrations });
  if (opened.status !== 'ready') throw new Error('expected ready');
  return { db: opened.store.db, close: () => opened.store.close(), dir };
}

const run = (db: Db, id: string): void => {
  db.prepare("INSERT INTO import_runs(id, source_kind, state, created_at, updated_at) VALUES(?, 'onenote', 'staged', ?, ?)").run(id, T, T);
};
const graphRun = (db: Db, id: string, extra = "'onenote', 0, 'listing'"): void => {
  db.prepare(`INSERT INTO import_graph_runs(run_id, connection_id, account_kind, kind, include_ink, phase, created_at, updated_at) VALUES(?, 'c1', 'work', ${extra}, ?, ?)`).run(id, T, T);
};

describe('savesphere.db migration 0025 import-graph', () => {
  it('is registered twenty-fifth and floors the reader at 25', () => {
    expect(SAVESPHERE_MIGRATIONS[24]).toBe(saveSphereMigration0025);
    expect(saveSphereMigration0025).toMatchObject({ version: 25, name: 'import-graph', minReaderVersion: 25 });
    expect(checksumOf(saveSphereMigration0025)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('upgrades an 0024 database and an older Hub refuses it', () => {
    const before = openReady(SAVESPHERE_MIGRATIONS.slice(0, 24));
    before.close();
    const after = openReady(SAVESPHERE_MIGRATIONS.slice(0, 25), before.dir);
    expect(getMeta(after.db, 'schema_version')).toBe('25');
    expect(getMeta(after.db, 'min_reader_version')).toBe('25');
    const tables = (after.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'import_graph_%' ORDER BY name").all() as Array<{ name: string }>).map((t) => t.name);
    expect(tables).toEqual(['import_graph_items', 'import_graph_requests', 'import_graph_runs', 'import_graph_versions']);
    after.close();
    expect(openSaveSphereDb(hubPaths(before.dir), { migrations: SAVESPHERE_MIGRATIONS.slice(0, 24) }).status).toBe('incompatible');
  });

  it('closes the kind, phase and pause words and cascades the work list from the run', () => {
    const { db, close } = openReady();
    run(db, 'r1');
    graphRun(db, 'r1');
    expect(() => graphRun(db, 'missing')).toThrow(); // a real run
    run(db, 'r2');
    expect(() => graphRun(db, 'r2', "'mail', 0, 'listing'")).toThrow();
    expect(() => graphRun(db, 'r2', "'onenote', 0, 'done'")).toThrow();
    expect(() => db.prepare("UPDATE import_graph_runs SET paused = 'because' WHERE run_id = 'r1'").run()).toThrow();
    db.prepare("UPDATE import_graph_runs SET paused = 'reauthorize-needed' WHERE run_id = 'r1'").run();
    const item = db.prepare("INSERT INTO import_graph_items(run_id, ordinal, kind, remote_id, title) VALUES('r1', ?, ?, ?, 't')");
    item.run(0, 'page', 'p1');
    expect(() => item.run(0, 'page', 'p2')).toThrow(); // one row per ordinal
    expect(() => item.run(1, 'page', 'p1')).toThrow(); // one row per kind and remote id
    item.run(1, 'section', 'p1');
    expect(() => item.run(2, 'chat', 'x')).toThrow();
    expect(() => db.prepare("UPDATE import_graph_items SET state = 'weird' WHERE run_id = 'r1' AND ordinal = 0").run()).toThrow();
    db.prepare("DELETE FROM import_runs WHERE id = 'r1'").run();
    expect(db.prepare('SELECT COUNT(*) AS n FROM import_graph_items').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM import_graph_runs').get()).toEqual({ n: 0 });
    close();
  });

  it('keeps one version per source id and the throttle ledger by connection', () => {
    const { db, close } = openReady();
    const version = db.prepare('INSERT INTO import_graph_versions(source_kind, source_id, version, updated_at) VALUES(?, ?, ?, ?)');
    version.run('onenote', 'p1', '2026-01-01T00:00:00Z', T);
    expect(() => version.run('onenote', 'p1', '2026-01-02T00:00:00Z', T)).toThrow();
    version.run('teams', 'p1', '2026-01-01T00:00:00Z', T);
    db.prepare('INSERT INTO import_graph_requests(connection_id, at) VALUES(?, ?)').run('c1', 1000);
    expect(() => db.prepare('INSERT INTO import_graph_requests(connection_id, at) VALUES(?, ?)').run('c1', -1)).toThrow();
    close();
  });
});
