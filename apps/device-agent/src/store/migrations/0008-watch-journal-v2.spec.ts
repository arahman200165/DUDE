import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { allRows, runMigrations } from '@dude-devtools/sqlite-store';
import type { Db } from '@dude-devtools/sqlite-store';
import { cleanupTemp, tempDir } from '../../testing/test-utils.js';
import { MIGRATIONS } from './index.js';
import { migration0008 } from './0008-watch-journal-v2.js';

afterEach(cleanupTemp);
const SHA = 'c'.repeat(64);

function migrate(db: Db, count: number): void {
  const result = runMigrations(db, MIGRATIONS.slice(0, count), { backupDir: tempDir(), now: () => new Date() });
  expect(result.status).toBe('ready');
}

describe('device store migration 0008 watch journal v2', () => {
  it('is the 8th numbered migration and additive for readers', () => {
    expect(migration0008).toMatchObject({ version: 8, name: 'watch-journal-v2', minReaderVersion: 1 });
    expect(MIGRATIONS.slice(0, 8).map((m) => m.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('copies the v1 rows unchanged (reason null) and then accepts gone and a closed reason', () => {
    const db = new DatabaseSync(':memory:') as unknown as Db;
    migrate(db, 7);
    db.prepare("INSERT INTO watch_journal(device_id, folder_id, path, size, mtime_ms, content_hash, outcome, captured_key, seen_at) VALUES('d', 'f', 'a.md', 3, 4, ?, 'captured', 'capture-key-0001', 5)").run(SHA);
    expect(() => db.prepare("INSERT INTO watch_journal(device_id, folder_id, path, size, mtime_ms, outcome, seen_at) VALUES('d', 'f', 'b.md', 1, 1, 'gone', 1)").run()).toThrow();
    migrate(db, 8);
    expect(allRows(db.prepare('SELECT path, size, mtime_ms, content_hash, outcome, reason, captured_key, seen_at FROM watch_journal'))).toEqual([
      { path: 'a.md', size: 3, mtime_ms: 4, content_hash: SHA, outcome: 'captured', reason: null, captured_key: 'capture-key-0001', seen_at: 5 },
    ]);
    db.prepare("INSERT INTO watch_journal(device_id, folder_id, path, size, mtime_ms, outcome, reason, seen_at) VALUES('d', 'f', 'b.md', 1, 1, 'gone', NULL, 1)").run();
    db.prepare("INSERT INTO watch_journal(device_id, folder_id, path, size, mtime_ms, outcome, reason, seen_at) VALUES('d', 'f', 'c.bin', 9, 1, 'skipped', 'size-limit', 1)").run();
    expect(() => db.prepare("INSERT INTO watch_journal(device_id, folder_id, path, size, mtime_ms, outcome, seen_at) VALUES('d', 'f', 'x', 1, 1, 'weird', 1)").run()).toThrow();
    expect(allRows(db.prepare("SELECT name FROM sqlite_master WHERE name = 'watch_journal_v1'"))).toEqual([]);
  });
});
