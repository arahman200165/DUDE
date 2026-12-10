import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checksumOf, getMeta } from '@dude-devtools/sqlite-store';
import type { Db } from '@dude-devtools/sqlite-store';
import { hubPaths } from '../../config/data-dir.js';
import { openSaveSphereDb } from '../open.js';
import { SAVESPHERE_MIGRATIONS } from './index.js';
import { saveSphereMigration0016 } from './0016-capture.js';

const T = '2026-12-07T00:00:00.000Z';
const SHA = 'a'.repeat(64);
const SHA2 = 'b'.repeat(64);
const KEY = '0192f0f4-7b7a-7a3e-8e1a-4c1f9a6f2b11';

function openReady(migrations = SAVESPHERE_MIGRATIONS, dir = mkdtempSync(path.join(os.tmpdir(), 'ss-0016-'))): { db: Db; close: () => void; dir: string } {
  const opened = openSaveSphereDb(hubPaths(dir), { migrations });
  if (opened.status !== 'ready') throw new Error('expected ready');
  return { db: opened.store.db, close: () => opened.store.close(), dir };
}
const count = (db: Db, table: string): number => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const item = (db: Db, id: string, type = 'bookmark'): void => {
  db.prepare('INSERT INTO items(id, type, title, created_at, updated_at) VALUES(?, ?, ?, ?, ?)').run(id, type, 't', T, T);
};
const blob = (db: Db, sha: string): void => {
  db.prepare('INSERT INTO blobs(sha256, size, created_at) VALUES(?, 1, ?)').run(sha, T);
};
const plan = (db: Db, sql: string): string => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>).map((r) => r.detail).join(' | ');

describe('savesphere.db migration 0016 capture', () => {
  it('is registered sixteenth and floors the reader at 16', () => {
    expect(SAVESPHERE_MIGRATIONS[15]).toBe(saveSphereMigration0016);
    expect(saveSphereMigration0016).toMatchObject({ version: 16, name: 'capture', minReaderVersion: 16 });
  });

  it('keeps its checksum (a shipped migration is never edited)', () => {
    expect(checksumOf(saveSphereMigration0016)).toBe('ad2ed34c3cc7c2b7a3b4d4ba8d330f94f50432ce0562dbe9da8828634a360187');
  });

  it('upgrades a store at version 15 and an older Hub refuses the upgraded database', () => {
    const before = openReady(SAVESPHERE_MIGRATIONS.slice(0, 15));
    expect(getMeta(before.db, 'schema_version')).toBe('15');
    before.close();
    const after = openReady(SAVESPHERE_MIGRATIONS.slice(0, 16), before.dir);
    expect(getMeta(after.db, 'schema_version')).toBe('16');
    expect(getMeta(after.db, 'min_reader_version')).toBe('16');
    after.close();
    expect(openSaveSphereDb(hubPaths(before.dir), { migrations: SAVESPHERE_MIGRATIONS.slice(0, 15) }).status).toBe('incompatible');
  });

  it('uses the idempotency key as the receipt primary key and survives the purge of its item', () => {
    const { db, close } = openReady();
    const receipt = db.prepare("INSERT INTO capture_receipts(key, item_id, channel, outcome, created_at) VALUES(?, ?, ?, ?, ?) ON CONFLICT(key) DO NOTHING");
    item(db, 'i1');
    expect(receipt.run(KEY, 'i1', 'quick', 'created', T).changes).toBe(1);
    expect(receipt.run(KEY, 'i2', 'share-android', 'seen-again', T).changes).toBe(0); // a replay is a no-op and the first answer stays
    expect(db.prepare('SELECT item_id, channel, outcome FROM capture_receipts WHERE key = ?').get(KEY)).toEqual({ item_id: 'i1', channel: 'quick', outcome: 'created' });
    expect(() => db.prepare("INSERT INTO capture_receipts(key, item_id, channel, outcome, created_at) VALUES('short', 'i1', 'quick', 'created', ?)").run(T)).toThrow();
    expect(() => db.prepare("INSERT INTO capture_receipts(key, item_id, channel, outcome, created_at) VALUES(?, 'i1', 'quick', 'merged', ?)").run('k'.repeat(36), T)).toThrow();
    expect(() => db.prepare("INSERT INTO capture_receipts(key, item_id, channel, outcome, created_at) VALUES(?, 'i1', '', 'created', ?)").run('j'.repeat(36), T)).toThrow();
    db.prepare("DELETE FROM items WHERE id = 'i1'").run();
    expect(count(db, 'capture_receipts')).toBe(1); // no foreign key: the receipt outlives the purged item
    expect(plan(db, "SELECT 1 FROM capture_receipts WHERE key = 'x'")).toContain('PRIMARY KEY');
    expect(plan(db, "DELETE FROM capture_receipts WHERE created_at < 'x'")).toContain('idx_capture_receipts_created');
    close();
  });

  it('logs each capture once on its item, cascades with the item and survives the pruning of receipts', () => {
    const { db, close } = openReady();
    item(db, 'i1');
    const event = (id: string, key: string, kind = 'captured', channel = 'quick'): void => {
      db.prepare('INSERT INTO capture_events(id, item_id, key, kind, channel, source, device_id, client_at, at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, 'i1', key, kind, channel, 'https://example.com/a', 'dev-1', T, T);
    };
    event('e1', KEY);
    expect(() => event('e2', KEY, 'seen-again')).toThrow(); // one event per key: a replay never logs twice
    expect(() => event('e3', 'x'.repeat(36), 'merged')).toThrow();
    expect(() => event('e4', 'y'.repeat(36), 'seen-again', 'gmail')).not.toThrow();
    expect(() => db.prepare("INSERT INTO capture_events(id, item_id, key, kind, channel, at) VALUES('e5', 'missing', ?, 'captured', 'quick', ?)").run('z'.repeat(36), T)).toThrow();
    expect(plan(db, "SELECT * FROM capture_events WHERE item_id = 'i1' ORDER BY at, id")).toContain('idx_capture_events_item');
    db.prepare("DELETE FROM items WHERE id = 'i1'").run();
    expect(count(db, 'capture_events')).toBe(0);
    close();
  });

  it('holds a bookmark per item with closed states, a non-unique normalized-url lookup and unfinished-work indexes', () => {
    const { db, close } = openReady();
    blob(db, SHA);
    item(db, 'b1');
    item(db, 'b2');
    const bookmark = (id: string, over: Record<string, string | null> = {}): void => {
      const row = { url: 'https://example.com/a?utm_source=x', normalized: 'https://example.com/a', fetch_state: 'pending', archive_state: 'none', icon: null, ...over };
      db.prepare('INSERT INTO bookmarks(item_id, url, normalized_url, fetch_state, archive_state, icon_sha256) VALUES(?, ?, ?, ?, ?, ?)').run(id, row.url, row.normalized, row.fetch_state, row.archive_state, row.icon);
    };
    bookmark('b1', { icon: SHA });
    bookmark('b2'); // the same normalized URL on a second item is allowed (the service decides about duplicates)
    expect(() => bookmark('b1')).toThrow(); // one row per item
    expect(() => bookmark('nope')).toThrow(); // foreign key
    item(db, 'b3');
    for (const [column, value] of [['fetch_state', 'fetching'], ['archive_state', 'archived']] as const) expect(() => bookmark('b3', { [column]: value })).toThrow();
    expect(() => bookmark('b3', { icon: SHA2 })).toThrow(); // the blob must exist in the catalogue
    expect(() => bookmark('b3', { url: '' })).toThrow();
    expect(db.prepare("SELECT fetch_state, archive_state, fetch_error, fetched_at FROM bookmarks WHERE item_id = 'b2'").get()).toEqual({ fetch_state: 'pending', archive_state: 'none', fetch_error: null, fetched_at: null });
    expect(plan(db, "SELECT item_id FROM bookmarks WHERE normalized_url = 'https://example.com/a'")).toContain('idx_bookmarks_normalized_url');
    expect(plan(db, "SELECT item_id FROM bookmarks WHERE fetch_state = 'pending'")).toContain('idx_bookmarks_fetch_pending');
    expect(plan(db, "SELECT item_id FROM bookmarks WHERE archive_state = 'pending'")).toContain('idx_bookmarks_archive_pending');
    db.prepare("DELETE FROM items WHERE id = 'b1'").run();
    expect(count(db, 'bookmarks')).toBe(1);
    expect(count(db, 'blobs')).toBe(1); // the catalogue is not touched by a cascade
    close();
  });

  it('records a derived artifact once per item, source, processor and version, and keeps shared sources apart', () => {
    const { db, close } = openReady();
    blob(db, SHA);
    blob(db, SHA2);
    item(db, 'i1');
    item(db, 'i2');
    const artifact = (id: string, itemId: string, over: { source?: string; processor?: string; version?: string; state?: string; error?: string | null; output?: string | null } = {}): void => {
      db.prepare('INSERT INTO derived_artifacts(id, item_id, kind, source_sha256, processor, processor_version, params_hash, state, error, output_sha256, output_size, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, itemId, 'readable-text', over.source ?? SHA, over.processor ?? 'readable-text', over.version ?? '1', 'p'.repeat(16), over.state ?? 'ok', over.error ?? null, over.output === undefined ? SHA2 : over.output, 10, T);
    };
    artifact('d1', 'i1');
    expect(() => artifact('d2', 'i1')).toThrow(); // idempotent on source, processor and version
    expect(() => artifact('d3', 'i1', { version: '2' })).not.toThrow(); // a new processor version is a new artifact
    expect(() => artifact('d4', 'i1', { processor: 'extract-text' })).not.toThrow();
    expect(() => artifact('d5', 'i2')).not.toThrow(); // two items sharing a source blob each keep their own
    expect(() => artifact('d6', 'i2', { source: 'g'.repeat(64), version: '9' })).toThrow(); // not a SHA-256
    expect(() => artifact('d7', 'i2', { source: SHA2, state: 'maybe' })).toThrow();
    expect(() => artifact('d8', 'i2', { source: SHA2, state: 'failed', error: 'timeout', output: null })).not.toThrow();
    expect(() => artifact('d9', 'i2', { source: SHA2, version: '3', state: 'ok', error: 'timeout' })).toThrow(); // an error only on a failed run
    expect(() => artifact('d10', 'i2', { source: SHA2, version: '4', state: 'failed', error: 'timeout' })).toThrow(); // a failed run has no output
    expect(plan(db, `SELECT id FROM derived_artifacts WHERE item_id = 'i1' AND source_sha256 = '${SHA}' AND processor = 'readable-text' AND processor_version = '1'`)).toContain('idx_derived_artifacts_identity');
    db.prepare("DELETE FROM items WHERE id = 'i1'").run();
    expect(db.prepare('SELECT id FROM derived_artifacts ORDER BY id').all()).toEqual([{ id: 'd5' }, { id: 'd8' }]);
    close();
  });
});
