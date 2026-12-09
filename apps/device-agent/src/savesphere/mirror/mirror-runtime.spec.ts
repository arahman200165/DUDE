import { afterEach, describe, expect, it } from 'vitest';
import { MIRROR_AGENT_METHODS } from '@dude/contracts';
import type { MirrorJournalRecord } from '@dude/contracts';
import { allRows } from '@dude/sqlite-store';
import { cleanupTemp, openReady, tempDir } from '../../testing/test-utils.js';
import { createMirrorRuntime, MirrorRuntimeError } from './mirror-runtime.js';

afterEach(cleanupTemp);

const SHA = 'a'.repeat(64);
const SHA2 = 'b'.repeat(64);
const id = (n: number): string => `item-${String(n).padStart(4, '0')}`;
const entry = (n: number, over: Partial<MirrorJournalRecord> = {}): MirrorJournalRecord => ({
  itemId: id(n), path: `Notes/Note ${n}.md`, textHash: SHA, frontMatterRaw: null, writtenAt: 1000 + n, state: 'written', reason: null, conflictPath: null, conflictHash: null, ...over,
});

function rig(device: string | null = 'device-1') {
  const store = openReady(tempDir());
  let current = device;
  const runtime = createMirrorRuntime({ db: store.db, deviceId: () => current, now: () => 5000 });
  return { store, db: store.db, runtime, setDevice: (d: string | null) => { current = d; } };
}

describe('Markdown mirror journal runtime (Agent side, PD-195)', () => {
  it('records a batch, looks it up by item id and never invents a row', async () => {
    const r = rig();
    expect(await r.runtime.call('mirror.journal.record', { grantId: 'grant-1', entries: [entry(1), entry(2, { frontMatterRaw: 'tags: [a]', state: 'needs-attention', reason: 'edited-outside', conflictPath: 'Notes/Note 2 (conflict).md', conflictHash: SHA2 })] })).toEqual({ recorded: 2 });
    expect(await r.runtime.call('mirror.journal.lookup', { grantId: 'grant-1', itemIds: [id(2), id(9), id(1)] })).toEqual([
      entry(2, { frontMatterRaw: 'tags: [a]', state: 'needs-attention', reason: 'edited-outside', conflictPath: 'Notes/Note 2 (conflict).md', conflictHash: SHA2 }), entry(1),
    ]);
    expect(await r.runtime.call('mirror.journal.lookup', { grantId: 'grant-1', itemIds: [] })).toEqual([]);
  });

  it('replaces a row on a later record (one row per item) and returns only metadata, never file text', async () => {
    const r = rig();
    await r.runtime.call('mirror.journal.record', { grantId: 'grant-1', entries: [entry(1)] });
    await r.runtime.call('mirror.journal.record', { grantId: 'grant-1', entries: [entry(1, { path: 'Moved/Note 1.md', textHash: SHA2, writtenAt: 9000, state: 'recycled' })] });
    const rows = await r.runtime.call('mirror.journal.lookup', { grantId: 'grant-1', itemIds: [id(1)] });
    expect(rows).toEqual([entry(1, { path: 'Moved/Note 1.md', textHash: SHA2, writtenAt: 9000, state: 'recycled' })]);
    expect(allRows(r.db.prepare('SELECT 1 FROM mirror_journal'))).toHaveLength(1);
    expect(Object.keys(rows[0]).sort()).toEqual(['conflictHash', 'conflictPath', 'frontMatterRaw', 'itemId', 'path', 'reason', 'state', 'textHash', 'writtenAt']);
    const columns = allRows<{ name: string }>(r.db.prepare('PRAGMA table_info(mirror_journal)')).map((c) => c.name);
    expect(columns).not.toContain('text');
    expect(columns).not.toContain('content');
  });

  it('finds a row by path ignoring case', async () => {
    const r = rig();
    await r.runtime.call('mirror.journal.record', { grantId: 'grant-1', entries: [entry(1, { path: 'Notes/Alpha.md' }), entry(2)] });
    expect(await r.runtime.call('mirror.journal.lookupPath', { grantId: 'grant-1', path: 'notes/ALPHA.md' })).toEqual(entry(1, { path: 'Notes/Alpha.md' }));
    expect(await r.runtime.call('mirror.journal.lookupPath', { grantId: 'grant-1', path: 'Notes/Alpha.md' })).toMatchObject({ itemId: id(1) });
    expect(await r.runtime.call('mirror.journal.lookupPath', { grantId: 'grant-1', path: 'Notes/Beta.md' })).toBeNull();
    expect(await r.runtime.call('mirror.journal.lookupPath', { grantId: 'grant-2', path: 'Notes/Alpha.md' })).toBeNull();
  });

  it('pages in item-id order with a next marker and ends with null', async () => {
    const r = rig();
    await r.runtime.call('mirror.journal.record', { grantId: 'grant-1', entries: [entry(3), entry(1), entry(5), entry(2), entry(4)] });
    const first = await r.runtime.call('mirror.journal.page', { grantId: 'grant-1', after: null, limit: 2 });
    expect(first.entries.map((e) => e.itemId)).toEqual([id(1), id(2)]);
    expect(first.next).toBe(id(2));
    const second = await r.runtime.call('mirror.journal.page', { grantId: 'grant-1', after: first.next, limit: 2 });
    expect(second.entries.map((e) => e.itemId)).toEqual([id(3), id(4)]);
    const third = await r.runtime.call('mirror.journal.page', { grantId: 'grant-1', after: second.next, limit: 2 });
    expect(third.entries.map((e) => e.itemId)).toEqual([id(5)]);
    expect(third.next).toBeNull();
    expect((await r.runtime.call('mirror.journal.page', { grantId: 'grant-1', after: null, limit: 500 })).next).toBeNull();
  });

  it('counts rows per state with the newest write time', async () => {
    const r = rig();
    expect(await r.runtime.call('mirror.journal.counts', { grantId: 'grant-1' })).toEqual({ byState: { written: 0, 'needs-attention': 0, recycled: 0, released: 0 }, lastWrittenAt: null });
    await r.runtime.call('mirror.journal.record', { grantId: 'grant-1', entries: [entry(1), entry(2), entry(3, { state: 'needs-attention', reason: 'path-occupied', writtenAt: 7000 }), entry(4, { state: 'released' })] });
    expect(await r.runtime.call('mirror.journal.counts', { grantId: 'grant-1' })).toEqual({ byState: { written: 2, 'needs-attention': 1, recycled: 0, released: 1 }, lastWrittenAt: 7000 });
  });

  it('forgets one item, then a whole grant together with its cursor', async () => {
    const r = rig();
    await r.runtime.call('mirror.journal.record', { grantId: 'grant-1', entries: [entry(1), entry(2), entry(3)] });
    await r.runtime.call('mirror.journal.record', { grantId: 'grant-2', entries: [entry(1)] });
    await r.runtime.call('mirror.cursor.set', { grantId: 'grant-1', cursor: id(2), done: false });
    await r.runtime.call('mirror.cursor.set', { grantId: 'grant-2', cursor: id(1), done: true });
    expect(await r.runtime.call('mirror.journal.forget', { grantId: 'grant-1', itemId: id(1) })).toEqual({ removed: 1 });
    expect(await r.runtime.call('mirror.journal.forget', { grantId: 'grant-1', itemId: id(1) })).toEqual({ removed: 0 });
    expect(await r.runtime.call('mirror.cursor.get', { grantId: 'grant-1' })).toEqual({ cursor: id(2), done: false });
    expect(await r.runtime.call('mirror.journal.forget', { grantId: 'grant-1' })).toEqual({ removed: 2 });
    expect(await r.runtime.call('mirror.cursor.get', { grantId: 'grant-1' })).toEqual({ cursor: null, done: false });
    expect(await r.runtime.call('mirror.journal.lookup', { grantId: 'grant-2', itemIds: [id(1)] })).toHaveLength(1);
    expect(await r.runtime.call('mirror.cursor.get', { grantId: 'grant-2' })).toEqual({ cursor: id(1), done: true });
  });

  it('gets and sets the initial-sync cursor, null before the first batch', async () => {
    const r = rig();
    expect(await r.runtime.call('mirror.cursor.get', { grantId: 'grant-1' })).toEqual({ cursor: null, done: false });
    expect(await r.runtime.call('mirror.cursor.set', { grantId: 'grant-1', cursor: id(7), done: false })).toEqual({ ok: true });
    expect(await r.runtime.call('mirror.cursor.get', { grantId: 'grant-1' })).toEqual({ cursor: id(7), done: false });
    await r.runtime.call('mirror.cursor.set', { grantId: 'grant-1', cursor: null, done: true });
    expect(await r.runtime.call('mirror.cursor.get', { grantId: 'grant-1' })).toEqual({ cursor: null, done: true });
    expect(allRows(r.db.prepare('SELECT updated_at FROM mirror_cursor'))).toEqual([{ updated_at: 5000 }]);
  });

  it('isolates grants and devices from each other', async () => {
    const r = rig('device-1');
    await r.runtime.call('mirror.journal.record', { grantId: 'grant-1', entries: [entry(1)] });
    await r.runtime.call('mirror.cursor.set', { grantId: 'grant-1', cursor: id(1), done: true });
    expect(await r.runtime.call('mirror.journal.lookup', { grantId: 'grant-2', itemIds: [id(1)] })).toEqual([]);
    expect((await r.runtime.call('mirror.journal.page', { grantId: 'grant-2', after: null, limit: 10 })).entries).toEqual([]);
    expect(await r.runtime.call('mirror.cursor.get', { grantId: 'grant-2' })).toEqual({ cursor: null, done: false });
    r.setDevice('device-2');
    expect(await r.runtime.call('mirror.journal.lookup', { grantId: 'grant-1', itemIds: [id(1)] })).toEqual([]);
    expect(await r.runtime.call('mirror.journal.lookupPath', { grantId: 'grant-1', path: 'Notes/Note 1.md' })).toBeNull();
    expect((await r.runtime.call('mirror.journal.counts', { grantId: 'grant-1' })).lastWrittenAt).toBeNull();
    expect(await r.runtime.call('mirror.cursor.get', { grantId: 'grant-1' })).toEqual({ cursor: null, done: false });
    expect(await r.runtime.call('mirror.journal.forget', { grantId: 'grant-1' })).toEqual({ removed: 0 });
    r.setDevice('device-1');
    expect(await r.runtime.call('mirror.journal.lookup', { grantId: 'grant-1', itemIds: [id(1)] })).toHaveLength(1);
  });

  it('rejects invalid params as invalid-params and writes nothing', async () => {
    const r = rig();
    const bad: Array<[Parameters<typeof r.runtime.call>[0], unknown]> = [
      ['mirror.journal.record', { grantId: 'grant-1', entries: [entry(1), { ...entry(2), state: 'weird' }] }],
      ['mirror.journal.record', { grantId: 'grant-1', entries: [{ ...entry(1), textHash: 'short' }] }],
      ['mirror.journal.record', { grantId: 'grant-1', entries: [{ ...entry(1), path: '../escape.md' }] }],
      ['mirror.journal.record', { grantId: 'grant-1', entries: [{ ...entry(1), reason: 'because' }] }],
      ['mirror.journal.record', { grantId: 'grant 1', entries: [entry(1)] }],
      ['mirror.journal.record', { grantId: 'grant-1', entries: [entry(1)], extra: 1 }],
      ['mirror.journal.lookup', { grantId: 'grant-1', itemIds: ['x'] }],
      ['mirror.journal.lookupPath', { grantId: 'grant-1', path: 'C:\\x.md' }],
      ['mirror.journal.page', { grantId: 'grant-1', after: null, limit: 0 }],
      ['mirror.journal.forget', { grantId: 'grant-1', itemId: 'x' }],
      ['mirror.cursor.set', { grantId: 'grant-1', cursor: id(1), done: 'yes' }],
      ['mirror.cursor.get', null],
    ];
    for (const [method, params] of bad) await expect(r.runtime.call(method, params), method).rejects.toMatchObject({ code: 'invalid-params' });
    expect(allRows(r.db.prepare('SELECT 1 FROM mirror_journal'))).toEqual([]);
    expect(allRows(r.db.prepare('SELECT 1 FROM mirror_cursor'))).toEqual([]);
  });

  it('skips nothing silently: a batch that parses records every entry, a malformed row never reaches storage', async () => {
    const r = rig();
    await expect(r.runtime.call('mirror.journal.record', { grantId: 'grant-1', entries: [entry(1), { ...entry(2), conflictHash: 'nope' }] })).rejects.toBeInstanceOf(MirrorRuntimeError);
    expect(allRows(r.db.prepare('SELECT 1 FROM mirror_journal'))).toEqual([]);
  });

  it('answers no-device without a device id and unknown-method for a method it does not own', async () => {
    const r = rig(null);
    for (const method of MIRROR_AGENT_METHODS) {
      const params = { 'mirror.journal.lookup': { grantId: 'g', itemIds: [] }, 'mirror.journal.lookupPath': { grantId: 'g', path: 'a.md' }, 'mirror.journal.page': { grantId: 'g', after: null, limit: 1 },
        'mirror.journal.record': { grantId: 'g', entries: [] }, 'mirror.journal.forget': { grantId: 'g' }, 'mirror.journal.counts': { grantId: 'g' }, 'mirror.cursor.get': { grantId: 'g' },
        'mirror.cursor.set': { grantId: 'g', cursor: null, done: false } }[method];
      await expect(r.runtime.call(method, params), method).rejects.toMatchObject({ code: 'no-device' });
    }
    await expect(r.runtime.call('mirror.nope' as never, {})).rejects.toMatchObject({ code: 'unknown-method' });
    await expect(r.runtime.call('toString' as never, {})).rejects.toMatchObject({ code: 'unknown-method' });
    expect(MIRROR_AGENT_METHODS).toEqual(['mirror.journal.lookup', 'mirror.journal.lookupPath', 'mirror.journal.page', 'mirror.journal.record', 'mirror.journal.forget', 'mirror.journal.counts', 'mirror.cursor.get', 'mirror.cursor.set']);
  });
});
