import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { allRows, runMigrations } from '@dude-devtools/sqlite-store';
import type { Db } from '@dude-devtools/sqlite-store';
import { cleanupTemp, tempDir } from '../../testing/test-utils.js';
import { MIGRATIONS } from './index.js';
import { migration0009 } from './0009-mirror-journal.js';

afterEach(cleanupTemp);
const SHA = 'c'.repeat(64);
/** The closed reasons of this migration's era (0010 adds three). */
const MIRROR_JOURNAL_REASONS = ['edited-outside', 'path-occupied', 'file-missing', 'attachment-unavailable', 'attachment-failed', 'recycle-unavailable', 'move-blocked'];

function migrate(db: Db, count: number): void {
  const result = runMigrations(db, MIGRATIONS.slice(0, count), { backupDir: tempDir(), now: () => new Date() });
  expect(result.status).toBe('ready');
}

const insert = (db: Db, over: { item?: string; path?: string; hash?: string; front?: string | null; at?: number; state?: string; reason?: string | null; conflictHash?: string | null } = {}): void => {
  db.prepare('INSERT INTO mirror_journal(device_id, grant_id, item_id, path, text_hash, front_matter, written_at, state, reason, conflict_path, conflict_hash) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run('d', 'g', over.item ?? 'item-0001', over.path ?? 'Notes/A.md', over.hash ?? SHA, over.front ?? null, over.at ?? 1, over.state ?? 'written', over.reason ?? null, over.conflictHash === undefined ? null : 'x.md', over.conflictHash ?? null);
};

describe('device store migration 0009 mirror journal', () => {
  it('is the 9th numbered migration and additive for readers', () => {
    expect(migration0009).toMatchObject({ version: 9, name: 'mirror-journal', minReaderVersion: 1 });
    expect(MIGRATIONS.slice(0, 9).map((m) => m.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it('applies on top of 0008, leaves the watch journal alone and creates both tables empty', () => {
    const db = new DatabaseSync(':memory:') as unknown as Db;
    migrate(db, 8);
    db.prepare("INSERT INTO watch_journal(device_id, folder_id, path, size, mtime_ms, outcome, seen_at) VALUES('d', 'f', 'a.md', 1, 1, 'gone', 1)").run();
    migrate(db, 9);
    expect(allRows(db.prepare('SELECT path FROM watch_journal'))).toEqual([{ path: 'a.md' }]);
    expect(allRows(db.prepare('SELECT 1 FROM mirror_journal'))).toEqual([]);
    expect(allRows(db.prepare('SELECT 1 FROM mirror_cursor'))).toEqual([]);
  });

  it('accepts every state and every closed reason and rejects anything else', () => {
    const db = new DatabaseSync(':memory:') as unknown as Db;
    migrate(db, 9);
    let n = 0;
    for (const state of ['written', 'needs-attention', 'recycled', 'released']) insert(db, { item: `item-state-${n++}`, state });
    for (const reason of MIRROR_JOURNAL_REASONS) insert(db, { item: `item-reason-${n++}`, state: 'needs-attention', reason });
    expect(allRows(db.prepare('SELECT 1 FROM mirror_journal'))).toHaveLength(4 + MIRROR_JOURNAL_REASONS.length);
    expect(() => insert(db, { item: 'item-bad-state', state: 'weird' })).toThrow();
    expect(() => insert(db, { item: 'item-bad-reason', state: 'needs-attention', reason: 'because' })).toThrow();
  });

  it('rejects a bad hash, a bad conflict hash, an empty path, a negative time and an oversized front matter', () => {
    const db = new DatabaseSync(':memory:') as unknown as Db;
    migrate(db, 9);
    expect(() => insert(db, { hash: 'abc' })).toThrow();
    expect(() => insert(db, { conflictHash: 'abc' })).toThrow();
    expect(() => insert(db, { path: '' })).toThrow();
    expect(() => insert(db, { at: -1 })).toThrow();
    expect(() => insert(db, { front: 'x'.repeat(65_537) })).toThrow();
    insert(db, { front: 'x'.repeat(65_536), conflictHash: SHA });
    expect(allRows(db.prepare('SELECT 1 FROM mirror_journal'))).toHaveLength(1);
    expect(() => insert(db, {})).toThrow();
  });

  it('answers a case-insensitive path lookup from the index', () => {
    const db = new DatabaseSync(':memory:') as unknown as Db;
    migrate(db, 9);
    insert(db, { item: 'item-0001', path: 'Notes/Alpha.md' });
    // INDEXED BY fails to prepare when the index cannot serve the NOCASE equality, so this proves the index matches the query.
    const query = "FROM mirror_journal INDEXED BY mirror_journal_path WHERE device_id = 'd' AND grant_id = 'g' AND path = 'notes/ALPHA.md' COLLATE NOCASE";
    const plan = allRows<{ detail: string }>(db.prepare(`EXPLAIN QUERY PLAN SELECT item_id ${query}`)).map((r) => r.detail).join(' ');
    expect(plan).toContain('mirror_journal_path');
    expect(allRows(db.prepare(`SELECT item_id ${query}`))).toEqual([{ item_id: 'item-0001' }]);
  });

  it('keeps a cursor per device and grant with a closed done flag', () => {
    const db = new DatabaseSync(':memory:') as unknown as Db;
    migrate(db, 9);
    db.prepare("INSERT INTO mirror_cursor(device_id, grant_id, cursor, done, updated_at) VALUES('d', 'g', NULL, 0, 1)").run();
    db.prepare("INSERT INTO mirror_cursor(device_id, grant_id, cursor, done, updated_at) VALUES('d', 'g2', 'item-0001', 1, 1)").run();
    expect(() => db.prepare("INSERT INTO mirror_cursor(device_id, grant_id, cursor, done, updated_at) VALUES('d', 'g', NULL, 0, 1)").run()).toThrow();
    expect(() => db.prepare("INSERT INTO mirror_cursor(device_id, grant_id, cursor, done, updated_at) VALUES('d', 'g3', NULL, 2, 1)").run()).toThrow();
    expect(() => db.prepare("INSERT INTO mirror_cursor(device_id, grant_id, cursor, done, updated_at) VALUES('d', 'g4', NULL, 0, -1)").run()).toThrow();
  });
});
