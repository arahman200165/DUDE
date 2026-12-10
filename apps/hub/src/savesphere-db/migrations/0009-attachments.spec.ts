import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checksumOf, getMeta } from '@dude-devtools/sqlite-store';
import type { Db } from '@dude-devtools/sqlite-store';
import { hubPaths } from '../../config/data-dir.js';
import { openSaveSphereDb } from '../open.js';
import { SAVESPHERE_MIGRATIONS } from './index.js';
import { saveSphereMigration0009 } from './0009-attachments.js';

const T = '2026-10-31T00:00:00.000Z';
const SHA = 'a'.repeat(64);

function openReady(): { db: Db; close: () => void } {
  const opened = openSaveSphereDb(hubPaths(mkdtempSync(path.join(os.tmpdir(), 'ss-0009-'))));
  if (opened.status !== 'ready') throw new Error('expected ready');
  return { db: opened.store.db, close: () => opened.store.close() };
}

const item = (db: Db, id: string, type = 'note'): void => {
  db.prepare('INSERT INTO items(id, type, title, created_at, updated_at) VALUES(?, ?, \'t\', ?, ?)').run(id, type, T, T);
};
const blob = (db: Db, sha = SHA): void => {
  db.prepare("INSERT OR IGNORE INTO blobs(sha256, size, created_at, state) VALUES(?, 3, ?, 'ok')").run(sha, T);
};
const attach = (db: Db, id: string, itemId: string, role = 'attachment', extra: { sha?: string; name?: string; mediaType?: string; size?: number; trashedAt?: string | null } = {}): void => {
  db.prepare('INSERT INTO attachments(id, item_id, blob_sha256, name, media_type, size, role, trashed_at, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, itemId, extra.sha ?? SHA, extra.name ?? 'a.txt', extra.mediaType ?? 'text/plain', extra.size ?? 3, role, extra.trashedAt ?? null, T);
};
const count = (db: Db, table: string): number => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

describe('savesphere.db migration 0009 attachments', () => {
  it('is registered ninth and floors the reader at 9', () => {
    expect(SAVESPHERE_MIGRATIONS[8]).toBe(saveSphereMigration0009);
    expect(saveSphereMigration0009).toMatchObject({ version: 9, name: 'attachments', minReaderVersion: 9 });
  });

  it('keeps its checksum (a shipped migration is never edited)', () => {
    expect(checksumOf(saveSphereMigration0009)).toBe('8cae6819e1663738f5cf0a20d3cfc967a078e55f1bd1e5607e92b16a602a37c1');
  });

  it('upgrades a store at version 8 and an older Hub refuses the upgraded database', () => {
    const paths = hubPaths(mkdtempSync(path.join(os.tmpdir(), 'ss-0009-')));
    const before = openSaveSphereDb(paths, { migrations: SAVESPHERE_MIGRATIONS.slice(0, 8) });
    if (before.status !== 'ready') throw new Error('expected ready');
    expect(getMeta(before.store.db, 'schema_version')).toBe('8');
    before.store.close();
    const after = openSaveSphereDb(paths, { migrations: SAVESPHERE_MIGRATIONS.slice(0, 9) });
    if (after.status !== 'ready') throw new Error('expected ready');
    expect(getMeta(after.store.db, 'schema_version')).toBe('9');
    expect(getMeta(after.store.db, 'min_reader_version')).toBe('9');
    after.store.close();
    expect(openSaveSphereDb(paths, { migrations: SAVESPHERE_MIGRATIONS.slice(0, 8) }).status).toBe('incompatible');
  });

  it('needs an existing item and an existing blob, and bounds name, media type and size', () => {
    const { db, close } = openReady();
    item(db, 'n');
    blob(db);
    attach(db, 'ok', 'n');
    expect(() => attach(db, 'ghost-item', 'nope')).toThrow(); // foreign key to items
    expect(() => attach(db, 'ghost-blob', 'n', 'attachment', { sha: 'b'.repeat(64) })).toThrow(); // foreign key to blobs
    expect(() => attach(db, 'no-name', 'n', 'attachment', { name: '' })).toThrow();
    expect(() => attach(db, 'long-name', 'n', 'attachment', { name: 'x'.repeat(256) })).toThrow();
    expect(() => attach(db, 'bad-type', 'n', 'attachment', { mediaType: 'x' })).toThrow();
    expect(() => attach(db, 'neg-size', 'n', 'attachment', { size: -1 })).toThrow();
    expect(() => attach(db, 'bad-role', 'n', 'cover')).toThrow();
    expect(db.prepare("SELECT revision, trashed_at, created_by_device FROM attachments WHERE id = 'ok'").get()).toEqual({ revision: 1, trashed_at: null, created_by_device: null });
    expect(count(db, 'attachments')).toBe(1);
    close();
  });

  it('allows one original per item (trashed or not), many attachments, and never a trashed original', () => {
    const { db, close } = openReady();
    item(db, 'f', 'file');
    item(db, 'n');
    blob(db);
    attach(db, 'orig', 'f', 'original');
    expect(() => attach(db, 'orig2', 'f', 'original')).toThrow(); // partial unique index
    attach(db, 'a1', 'n');
    attach(db, 'a2', 'n');
    attach(db, 'a3', 'n', 'attachment', { trashedAt: T });
    expect(() => db.prepare("UPDATE attachments SET trashed_at = ? WHERE id = 'orig'").run(T)).toThrow(); // an original leaves with its item
    expect(() => attach(db, 'orig-trashed', 'n', 'original', { trashedAt: T })).toThrow();
    expect(db.prepare("UPDATE attachments SET trashed_at = ?, revision = 2 WHERE id = 'a1'").run(T).changes).toBe(1);
    close();
  });

  it('cascades from the item but never from the blob, and leaves blob_refs alone (the purge releases them)', () => {
    const { db, close } = openReady();
    item(db, 'n');
    blob(db);
    attach(db, 'a1', 'n');
    db.prepare("INSERT INTO blob_refs(blob_sha256, owner_kind, owner_id, created_at) VALUES(?, 'attachment', 'a1', ?)").run(SHA, T);
    expect(() => db.prepare('DELETE FROM blobs WHERE sha256 = ?').run(SHA)).toThrow(); // referenced
    db.prepare("DELETE FROM items WHERE id = 'n'").run();
    expect(count(db, 'attachments')).toBe(0);
    expect(count(db, 'blob_refs')).toBe(1);
    close();
  });

  it('answers the per-item list, the blob lookup and the trash list from their indexes', () => {
    const { db, close } = openReady();
    const plan = (sql: string, ...params: Array<string>): string => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>).map((r) => r.detail).join(' | ');
    expect(plan('SELECT id FROM attachments WHERE item_id = ? ORDER BY created_at, id', 'n')).toContain('idx_attachments_item');
    expect(plan('SELECT id FROM attachments WHERE blob_sha256 = ? ORDER BY created_at, id LIMIT 1', SHA)).toContain('idx_attachments_blob');
    expect(plan('SELECT id FROM attachments WHERE trashed_at IS NOT NULL AND trashed_at <= ? ORDER BY trashed_at, id', T)).toContain('idx_attachments_trashed');
    close();
  });
});
