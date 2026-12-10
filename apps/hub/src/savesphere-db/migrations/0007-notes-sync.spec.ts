import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checksumOf, getMeta } from '@dude-devtools/sqlite-store';
import type { Db } from '@dude-devtools/sqlite-store';
import { hubPaths } from '../../config/data-dir.js';
import { openSaveSphereDb } from '../open.js';
import { SAVESPHERE_MIGRATIONS } from './index.js';
import { saveSphereMigration0007 } from './0007-notes-sync.js';

const T = '2026-10-31T00:00:00.000Z';

function openReady(): { db: Db; close: () => void } {
  const opened = openSaveSphereDb(hubPaths(mkdtempSync(path.join(os.tmpdir(), 'ss-0007-'))));
  if (opened.status !== 'ready') throw new Error('expected ready');
  return { db: opened.store.db, close: () => opened.store.close() };
}

describe('savesphere.db migration 0007 notes sync', () => {
  it('is registered seventh and floors the reader at 7', () => {
    expect(SAVESPHERE_MIGRATIONS[6]).toBe(saveSphereMigration0007);
    expect(saveSphereMigration0007).toMatchObject({ version: 7, name: 'notes-sync', minReaderVersion: 7 });
  });

  it('keeps its checksum (a shipped migration is never edited)', () => {
    expect(checksumOf(saveSphereMigration0007)).toBe('e8e6d43851a713672239d67a7c2505d075ceb4d9bf0bf5a5a13723920e631027');
  });

  it('upgrades a store at version 6 and an older Hub refuses the upgraded database', () => {
    const paths = hubPaths(mkdtempSync(path.join(os.tmpdir(), 'ss-0007-')));
    const before = openSaveSphereDb(paths, { migrations: SAVESPHERE_MIGRATIONS.slice(0, 6) });
    if (before.status !== 'ready') throw new Error('expected ready');
    expect(getMeta(before.store.db, 'schema_version')).toBe('6');
    before.store.close();
    const after = openSaveSphereDb(paths, { migrations: SAVESPHERE_MIGRATIONS.slice(0, 7) });
    if (after.status !== 'ready') throw new Error('expected ready');
    expect(getMeta(after.store.db, 'schema_version')).toBe('7');
    expect(getMeta(after.store.db, 'min_reader_version')).toBe('7');
    after.store.close();
    expect(openSaveSphereDb(paths, { migrations: SAVESPHERE_MIGRATIONS.slice(0, 6) }).status).toBe('incompatible');
  });

  it('numbers the feed monotonically and never reuses a sequence number', () => {
    const { db, close } = openReady();
    const append = (kind = 'item', op = 'upsert', revision = 1): number =>
      Number(db.prepare('INSERT INTO change_feed(entity_kind, entity_id, op, revision, at, device_id) VALUES(?, ?, ?, ?, ?, NULL)').run(kind, 'e', op, revision, T).lastInsertRowid);
    const first = append();
    const second = append('collection', 'delete', 3);
    expect(second).toBeGreaterThan(first);
    expect(() => append('item', 'rename')).toThrow();
    expect(() => append('', 'upsert')).toThrow();
    expect(() => append('item', 'upsert', -1)).toThrow();
    db.prepare('DELETE FROM change_feed').run();
    expect(append()).toBeGreaterThan(second); // AUTOINCREMENT: a compaction never hands a number out twice
    const plan = (db.prepare("EXPLAIN QUERY PLAN SELECT seq FROM change_feed WHERE entity_kind = 'item' AND entity_id = 'e' ORDER BY seq DESC LIMIT 1").all() as Array<{ detail: string }>)
      .map((r) => r.detail)
      .join('\n');
    expect(plan).toContain('idx_change_feed_entity');
    close();
  });

  it('records an operation once per device, with or without a feed row', () => {
    const { db, close } = openReady();
    const apply = (device: string, op: string, seq: number | null): void => {
      db.prepare('INSERT INTO applied_ops(device_id, op_id, applied_seq, applied_at) VALUES(?, ?, ?, ?)').run(device, op, seq, T);
    };
    apply('d1', 'op1', 1);
    apply('d2', 'op1', 2); // the same op id from another device is another operation
    apply('d1', 'op2', null); // an operation that changed nothing
    expect(() => apply('d1', 'op1', 3)).toThrow();
    expect(db.prepare("SELECT applied_seq FROM applied_ops WHERE device_id = 'd1' AND op_id = 'op2'").get()).toEqual({ applied_seq: null });
    close();
  });

  it('keeps one tombstone per entity', () => {
    const { db, close } = openReady();
    const tombstone = (kind: string, id: string, revision = 2): void => {
      db.prepare('INSERT INTO tombstones(entity_kind, entity_id, deleted_at, revision) VALUES(?, ?, ?, ?)').run(kind, id, T, revision);
    };
    tombstone('item', 'a');
    tombstone('collection', 'a'); // ids are only unique within a kind
    expect(() => tombstone('item', 'a')).toThrow();
    expect(() => tombstone('item', 'b', -1)).toThrow();
    expect(() => tombstone('', 'c')).toThrow();
    close();
  });

  it('constrains replica registrations', () => {
    const { db, close } = openReady();
    const replica = (id: string, extra: { enabled?: number; budget?: number; seq?: number; used?: number } = {}): void => {
      db.prepare('INSERT INTO replicas(device_id, enabled, last_seq, budget_bytes, used_bytes, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?)').run(
        id,
        extra.enabled ?? 0,
        extra.seq ?? 0,
        extra.budget ?? 10 * 1024 ** 3,
        extra.used ?? 0,
        T,
        T,
      );
    };
    replica('d1');
    expect(() => replica('d1')).toThrow();
    expect(() => replica('d2', { enabled: 2 })).toThrow();
    expect(() => replica('d3', { budget: -1 })).toThrow();
    expect(() => replica('d4', { seq: -1 })).toThrow();
    expect(() => replica('d5', { used: -1 })).toThrow();
    expect(db.prepare("SELECT enabled, confirmed_at, last_seq FROM replicas WHERE device_id = 'd1'").get()).toEqual({ enabled: 0, confirmed_at: null, last_seq: 0 });
    close();
  });
});
