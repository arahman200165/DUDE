import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checksumOf, getMeta } from '@dude-devtools/sqlite-store';
import type { Db } from '@dude-devtools/sqlite-store';
import { hubPaths } from '../../config/data-dir.js';
import { openSaveSphereDb } from '../open.js';
import { SAVESPHERE_MIGRATIONS } from './index.js';
import { saveSphereMigration0006 } from './0006-notes-core.js';

const T = '2026-10-31T00:00:00.000Z';

function openReady(): { db: Db; close: () => void } {
  const opened = openSaveSphereDb(hubPaths(mkdtempSync(path.join(os.tmpdir(), 'ss-0006-'))));
  if (opened.status !== 'ready') throw new Error('expected ready');
  return { db: opened.store.db, close: () => opened.store.close() };
}

const item = (db: Db, id: string, type = 'note', extra: Record<string, string | number | null> = {}): void => {
  const row = { pinned: 0, archived: 0, needs_review: 0, purge_eligible: 0, deleted_edit: 0, trashed_at: null, conflict_of: null, ...extra };
  db.prepare(
    'INSERT INTO items(id, type, title, pinned, archived, needs_review, purge_eligible, deleted_edit, trashed_at, conflict_of, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(id, type, 't', row.pinned, row.archived, row.needs_review, row.purge_eligible, row.deleted_edit, row.trashed_at, row.conflict_of, T, T);
};
const count = (db: Db, table: string): number => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

describe('savesphere.db migration 0006 notes core', () => {
  it('is registered sixth and floors the reader at 6', () => {
    expect(SAVESPHERE_MIGRATIONS[5]).toBe(saveSphereMigration0006);
    expect(saveSphereMigration0006).toMatchObject({ version: 6, name: 'notes-core', minReaderVersion: 6 });
  });

  it('keeps its checksum (a shipped migration is never edited)', () => {
    expect(checksumOf(saveSphereMigration0006)).toBe('4f54cbdbef4ed7e84de10b29550893d94e769062f3834388f9016335520b97a6');
  });

  it('upgrades a store at version 5 and an older Hub refuses the upgraded database', () => {
    const paths = hubPaths(mkdtempSync(path.join(os.tmpdir(), 'ss-0006-')));
    const before = openSaveSphereDb(paths, { migrations: SAVESPHERE_MIGRATIONS.slice(0, 5) });
    if (before.status !== 'ready') throw new Error('expected ready');
    expect(getMeta(before.store.db, 'schema_version')).toBe('5');
    before.store.close();
    const after = openSaveSphereDb(paths, { migrations: SAVESPHERE_MIGRATIONS.slice(0, 6) });
    if (after.status !== 'ready') throw new Error('expected ready');
    expect(getMeta(after.store.db, 'schema_version')).toBe('6');
    expect(getMeta(after.store.db, 'min_reader_version')).toBe('6');
    after.store.close();
    expect(openSaveSphereDb(paths, { migrations: SAVESPHERE_MIGRATIONS.slice(0, 5) }).status).toBe('incompatible');
  });

  it('restricts items to note and file (the vault types never live here) and enforces the flag and trash rules', () => {
    const { db, close } = openReady();
    item(db, 'a');
    item(db, 'f', 'file');
    for (const vault of ['secure-note', 'credential', 'id-record']) expect(() => item(db, `v-${vault}`, vault)).toThrow();
    expect(() => item(db, 'dup')).not.toThrow();
    expect(() => item(db, 'dup')).toThrow(); // primary key
    expect(() => item(db, 'p', 'note', { pinned: 2 })).toThrow();
    expect(() => item(db, 'self', 'note', { conflict_of: 'self' })).toThrow();
    expect(() => item(db, 'pe', 'note', { purge_eligible: 1 })).toThrow(); // only a trashed item is purge eligible
    expect(() => item(db, 'pe2', 'note', { purge_eligible: 1, trashed_at: T })).not.toThrow();
    expect(() => db.prepare("UPDATE items SET revision = 0 WHERE id = 'a'").run()).toThrow();
    expect(() => db.prepare("INSERT INTO items(id, type, created_at, updated_at) VALUES('d', 'note', ?, ?)").run(T, T)).not.toThrow(); // title and flags default
    expect(db.prepare("SELECT revision, title, needs_review FROM items WHERE id = 'd'").get()).toEqual({ revision: 1, title: '', needs_review: 0 });
    close();
  });

  it('keeps a conflict copy when its original is purged', () => {
    const { db, close } = openReady();
    item(db, 'original');
    item(db, 'copy', 'note', { needs_review: 1, conflict_of: 'original' });
    expect(() => item(db, 'orphan', 'note', { conflict_of: 'missing' })).toThrow(); // foreign key
    db.prepare("DELETE FROM items WHERE id = 'original'").run();
    expect(db.prepare("SELECT conflict_of, needs_review FROM items WHERE id = 'copy'").get()).toEqual({ conflict_of: null, needs_review: 1 });
    close();
  });

  it('keeps collections hierarchical: a parent delete moves children to the root, a delete takes the membership with it', () => {
    const { db, close } = openReady();
    const collection = (id: string, parent: string | null = null, name = 'n'): void => {
      db.prepare('INSERT INTO collections(id, parent_id, name, created_at, updated_at) VALUES(?, ?, ?, ?, ?)').run(id, parent, name, T, T);
    };
    collection('root');
    collection('child', 'root');
    expect(() => collection('self', 'self')).toThrow();
    expect(() => collection('bad', 'missing')).toThrow();
    expect(() => collection('empty', null, '')).toThrow();
    item(db, 'a');
    const member = (itemId: string, collectionId: string): void => {
      db.prepare('INSERT INTO collection_members(item_id, collection_id, added_at) VALUES(?, ?, ?)').run(itemId, collectionId, T);
    };
    member('a', 'child');
    expect(() => member('a', 'child')).toThrow(); // one membership per pair
    expect(() => member('missing', 'child')).toThrow();
    expect(() => member('a', 'missing')).toThrow();
    db.prepare("DELETE FROM collections WHERE id = 'root'").run();
    expect(db.prepare("SELECT parent_id FROM collections WHERE id = 'child'").get()).toEqual({ parent_id: null });
    db.prepare("DELETE FROM collections WHERE id = 'child'").run();
    expect(count(db, 'collection_members')).toBe(0);
    expect(count(db, 'items')).toBe(1);
    close();
  });

  it('keeps tag names unique ignoring case and cascades tagging from either side', () => {
    const { db, close } = openReady();
    const tag = (id: string, name: string): void => {
      db.prepare('INSERT INTO tags(id, name, created_at) VALUES(?, ?, ?)').run(id, name, T);
    };
    tag('t1', 'Reading');
    expect(() => tag('t2', 'reading')).toThrow();
    expect(() => tag('t3', 'READING')).toThrow();
    expect(() => tag('t4', '')).toThrow();
    expect(() => tag('t5', 'Reading List')).not.toThrow();
    expect(db.prepare("SELECT id FROM tags WHERE name = 'rEaDiNg'").get()).toEqual({ id: 't1' });
    item(db, 'a');
    item(db, 'b');
    const tagItem = (itemId: string, tagId: string): void => {
      db.prepare('INSERT INTO item_tags(item_id, tag_id, added_at) VALUES(?, ?, ?)').run(itemId, tagId, T);
    };
    tagItem('a', 't1');
    tagItem('b', 't1');
    expect(() => tagItem('a', 't1')).toThrow();
    expect(() => tagItem('a', 'missing')).toThrow();
    db.prepare("DELETE FROM items WHERE id = 'a'").run();
    expect(count(db, 'item_tags')).toBe(1);
    db.prepare("DELETE FROM tags WHERE id = 't1'").run();
    expect(count(db, 'item_tags')).toBe(0);
    close();
  });

  it('constrains links, answers backlinks from an index, and removes the links of a purged target', () => {
    const { db, close } = openReady();
    item(db, 'src');
    item(db, 'dst');
    const link = (id: string, to: string | null, extra: { block?: string | null; text?: string | null; source?: string; from?: string } = {}): void => {
      db.prepare('INSERT INTO links(id, from_item_id, to_item_id, to_block_id, target_text, source, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)').run(
        id,
        extra.from ?? 'src',
        to,
        extra.block ?? null,
        extra.text ?? null,
        extra.source ?? 'wikilink',
        T,
      );
    };
    link('l1', 'dst', { text: 'Dst' });
    link('l2', 'dst', { block: 'blk-1', source: 'manual' });
    link('l3', null, { text: 'Not Written Yet' }); // unresolved wikilink
    expect(() => link('l4', null)).toThrow(); // unresolved needs its target text
    expect(() => link('l5', null, { block: 'blk', text: 'x' })).toThrow(); // a block pointer needs an item
    expect(() => link('l6', 'dst', { source: 'auto' })).toThrow();
    expect(() => link('l6b', 'dst')).toThrow(); // a wikilink always carries its text
    expect(() => link('l7', 'dst', { from: 'missing' })).toThrow();
    expect(() => link('l8', 'missing', { text: 'x' })).toThrow();
    const plan = (sql: string, ...args: string[]): string =>
      (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as Array<{ detail: string }>).map((r) => r.detail).join('\n');
    expect(plan('SELECT from_item_id FROM links WHERE to_item_id = ?', 'dst')).toContain('idx_links_backlinks');
    expect(plan('SELECT id FROM links WHERE to_item_id = ? AND to_block_id = ?', 'dst', 'blk-1')).toContain('idx_links_to_block');
    expect(plan('SELECT id FROM links WHERE to_item_id IS NULL AND target_text = ? COLLATE NOCASE', 'x')).toContain('idx_links_unresolved');
    expect(db.prepare("SELECT id FROM links WHERE to_item_id IS NULL AND target_text = 'not written yet' COLLATE NOCASE").all()).toEqual([{ id: 'l3' }]);
    db.prepare("UPDATE links SET to_item_id = NULL, to_block_id = NULL WHERE id = 'l1'").run(); // the purge service's demotion of a wikilink
    db.prepare("DELETE FROM items WHERE id = 'dst'").run();
    expect(db.prepare('SELECT id FROM links ORDER BY id').all()).toEqual([{ id: 'l1' }, { id: 'l3' }]); // the manual link went with its target
    close();
  });

  it('removes the links of a purged source', () => {
    const { db, close } = openReady();
    item(db, 'src');
    db.prepare("INSERT INTO links(id, from_item_id, target_text, source, created_at) VALUES('l', 'src', 'x', 'wikilink', ?)").run(T);
    db.prepare("DELETE FROM items WHERE id = 'src'").run();
    expect(count(db, 'links')).toBe(0);
    close();
  });

  it('serves the list views from partial indexes', () => {
    const { db, close } = openReady();
    const plan = (sql: string): string => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>).map((r) => r.detail).join('\n');
    expect(plan('SELECT id FROM items WHERE trashed_at IS NULL AND archived = 0 ORDER BY updated_at DESC, id LIMIT 50')).toContain('idx_items_active');
    expect(plan('SELECT id FROM items WHERE pinned = 1 AND trashed_at IS NULL ORDER BY updated_at DESC, id')).toContain('idx_items_pinned');
    expect(plan('SELECT id FROM items WHERE needs_review = 1 AND trashed_at IS NULL ORDER BY updated_at DESC, id')).toContain('idx_items_needs_review');
    expect(plan('SELECT id FROM items WHERE trashed_at IS NOT NULL ORDER BY trashed_at, id')).toContain('idx_items_trashed');
    close();
  });
});
