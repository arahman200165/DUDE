import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checksumOf, getMeta } from '@dude-devtools/sqlite-store';
import type { Db } from '@dude-devtools/sqlite-store';
import { hubPaths } from '../../config/data-dir.js';
import { openSaveSphereDb } from '../open.js';
import { SAVESPHERE_MIGRATIONS } from './index.js';
import { saveSphereMigration0008 } from './0008-documents.js';

const T = '2026-10-31T00:00:00.000Z';
const BYTES = new Uint8Array([1, 2, 3]);

function openReady(): { db: Db; close: () => void } {
  const opened = openSaveSphereDb(hubPaths(mkdtempSync(path.join(os.tmpdir(), 'ss-0008-'))), { migrations: SAVESPHERE_MIGRATIONS.slice(0, 8) }); // the schema as 0008 shipped it; 0026 re-keys it by doc_id
  if (opened.status !== 'ready') throw new Error('expected ready');
  return { db: opened.store.db, close: () => opened.store.close() };
}

const item = (db: Db, id: string): void => {
  db.prepare("INSERT INTO items(id, type, title, created_at, updated_at) VALUES(?, 'note', 't', ?, ?)").run(id, T, T);
};
const state = (db: Db, id: string): void => {
  db.prepare('INSERT INTO doc_state(item_id, state, state_bytes, updated_at) VALUES(?, ?, ?, ?)').run(id, BYTES, BYTES.byteLength, T);
};
const count = (db: Db, table: string): number => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

describe('savesphere.db migration 0008 documents', () => {
  it('is registered eighth and floors the reader at 8', () => {
    expect(SAVESPHERE_MIGRATIONS[7]).toBe(saveSphereMigration0008);
    expect(saveSphereMigration0008).toMatchObject({ version: 8, name: 'documents', minReaderVersion: 8 });
  });

  it('keeps its checksum (a shipped migration is never edited)', () => {
    expect(checksumOf(saveSphereMigration0008)).toBe('228db34ab1ac36cec5480010305185fc8fbb47532fb68ffcf622f6804be3afd2');
  });

  it('upgrades a store at version 7 and an older Hub refuses the upgraded database', () => {
    const paths = hubPaths(mkdtempSync(path.join(os.tmpdir(), 'ss-0008-')));
    const before = openSaveSphereDb(paths, { migrations: SAVESPHERE_MIGRATIONS.slice(0, 7) });
    if (before.status !== 'ready') throw new Error('expected ready');
    expect(getMeta(before.store.db, 'schema_version')).toBe('7');
    before.store.close();
    const after = openSaveSphereDb(paths, { migrations: SAVESPHERE_MIGRATIONS.slice(0, 8) });
    if (after.status !== 'ready') throw new Error('expected ready');
    expect(getMeta(after.store.db, 'schema_version')).toBe('8');
    expect(getMeta(after.store.db, 'min_reader_version')).toBe('8');
    after.store.close();
    expect(openSaveSphereDb(paths, { migrations: SAVESPHERE_MIGRATIONS.slice(0, 7) }).status).toBe('incompatible');
  });

  it('keeps one state row per item, only for an existing item, with a non-negative sequence', () => {
    const { db, close } = openReady();
    item(db, 'a');
    state(db, 'a');
    expect(() => state(db, 'a')).toThrow();
    expect(() => state(db, 'ghost')).toThrow(); // foreign key
    expect(db.prepare("SELECT last_seq, snapshotted_seq, materialized_seq, last_edit_at FROM doc_state WHERE item_id = 'a'").get()).toEqual({ last_seq: 0, snapshotted_seq: 0, materialized_seq: 0, last_edit_at: null });
    expect(() => db.prepare("UPDATE doc_state SET last_seq = -1 WHERE item_id = 'a'").run()).toThrow();
    close();
  });

  it('numbers updates per document and restricts their origin', () => {
    const { db, close } = openReady();
    item(db, 'a');
    item(db, 'b');
    state(db, 'a');
    state(db, 'b');
    const push = (id: string, seq: number, origin = 'client', device: string | null = 'd1'): void => {
      db.prepare('INSERT INTO doc_updates(item_id, seq, update_bytes, bytes, origin, device_id, at) VALUES(?, ?, ?, ?, ?, ?, ?)').run(id, seq, BYTES, BYTES.byteLength, origin, device, T);
    };
    push('a', 1);
    push('b', 1); // numbering is per document
    push('a', 2, 'hub-repair', null);
    expect(() => push('a', 2)).toThrow();
    expect(() => push('a', 0)).toThrow();
    expect(() => push('a', 3, 'server')).toThrow();
    close();
  });

  it('constrains snapshots to the four kinds and a bounded label, and serves the thinning sweep from an index', () => {
    const { db, close } = openReady();
    item(db, 'a');
    state(db, 'a');
    const snap = (id: string, kind: string, label: string | null = null): void => {
      db.prepare('INSERT INTO doc_snapshots(id, item_id, seq, state, bytes, kind, label, created_at) VALUES(?, ?, 0, ?, ?, ?, ?, ?)').run(id, 'a', BYTES, BYTES.byteLength, kind, label, T);
    };
    for (const kind of ['idle', 'pre-restore', 'named', 'restore-base']) snap(`s-${kind}`, kind, kind === 'named' ? 'Before the rewrite' : null);
    expect(() => snap('x', 'metadata')).toThrow();
    expect(() => snap('y', 'named', '')).toThrow();
    expect(() => snap('z', 'named', 'l'.repeat(121))).toThrow();
    const plan = (sql: string): string => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>).map((r) => r.detail).join('\n');
    expect(plan("SELECT id FROM doc_snapshots WHERE kind = 'idle' AND created_at < '2026-01-01'")).toContain('idx_doc_snapshots_kind');
    expect(plan("SELECT id FROM doc_snapshots WHERE item_id = 'a' ORDER BY created_at DESC")).toContain('idx_doc_snapshots_item');
    close();
  });

  it('keeps every passage of a block, even a duplicated block ID, and a rowid for the search index', () => {
    const { db, close } = openReady();
    item(db, 'a');
    state(db, 'a');
    const block = (ordinal: number, blockId: string, kind = 'paragraph'): void => {
      db.prepare('INSERT INTO doc_blocks(item_id, ordinal, block_id, kind, text, hash) VALUES(?, ?, ?, ?, ?, ?)').run('a', ordinal, blockId, kind, 'text', 'h');
    };
    block(0, 'b1');
    block(1, 'b1'); // concurrent splits can duplicate an ID until the repair; the passage is still written
    expect(() => block(1, 'b2')).toThrow();
    expect(() => block(2, '')).toThrow();
    expect(() => block(2, 'b'.repeat(65))).toThrow();
    expect(() => block(2, 'b3', '')).toThrow();
    expect((db.prepare('SELECT rowid FROM doc_blocks LIMIT 1').get() as { rowid: number }).rowid).toBeGreaterThan(0);
    close();
  });

  it('removes the whole document when its item is deleted', () => {
    const { db, close } = openReady();
    item(db, 'a');
    state(db, 'a');
    db.prepare('INSERT INTO doc_updates(item_id, seq, update_bytes, bytes, device_id, at) VALUES(?, 1, ?, 3, NULL, ?)').run('a', BYTES, T);
    db.prepare("INSERT INTO doc_snapshots(id, item_id, seq, state, bytes, kind, created_at) VALUES('s', 'a', 1, ?, 3, 'idle', ?)").run(BYTES, T);
    db.prepare("INSERT INTO doc_blocks(item_id, ordinal, block_id, kind, text, hash) VALUES('a', 0, 'b', 'paragraph', 't', 'h')").run();
    db.prepare("DELETE FROM items WHERE id = 'a'").run();
    for (const table of ['doc_state', 'doc_updates', 'doc_snapshots', 'doc_blocks']) expect(count(db, table), table).toBe(0);
    close();
  });
});
