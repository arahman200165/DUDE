import { describe, expect, it } from 'vitest';
import { SAVESPHERE_CACHE_MAX_ITEMS, SAVESPHERE_CACHE_TTL_MS, SaveSphereReadCache } from './savesphere-read-cache';
import { collection, item, tag } from './testing/fake-savesphere-port';
import { createFakeCacheBackend } from './testing/fake-cache-backend';

const DAY = 24 * 60 * 60 * 1000;

function setup(options: { maxItems?: number; ttlMs?: number } = {}) {
  const fake = createFakeCacheBackend();
  const clock = { now: 1_000_000_000_000 };
  const cache = new SaveSphereReadCache(fake.backend, { now: () => clock.now, ...options });
  return { ...fake, clock, cache };
}

describe('SaveSphereReadCache (Milestone 875, chunk B; PD-172)', () => {
  it('defaults to a 14-day time to live and a 500-row cap', () => {
    expect(SAVESPHERE_CACHE_TTL_MS).toBe(14 * DAY);
    expect(SAVESPHERE_CACHE_MAX_ITEMS).toBe(500);
  });

  it('stores note and file rows and reads them back', async () => {
    const { cache } = setup();
    expect(await cache.recordItems([item('a'), item('b', { type: 'file' })])).toBe(2);
    expect((await cache.items()).map((row) => row.id).sort()).toEqual(['a', 'b']);
  });

  it('refuses vault types at write: nothing is stored and an existing record of that id is removed', async () => {
    const { cache, stores } = setup();
    await cache.recordItems([item('a')]);
    const vault = ['secure-note', 'credential', 'id-record', 'something-new'].map((type, index) => item(`v${index}`, { type } as never));
    expect(await cache.recordItems([...vault, item('a', { type: 'credential' } as never)])).toBe(0);
    expect([...stores.items.keys()]).toEqual([]);
    expect(await cache.items()).toEqual([]);
  });

  it('never stores a trashed row and removes the cached copy of one that was trashed', async () => {
    const { cache } = setup();
    await cache.recordItems([item('a'), item('b')]);
    await cache.recordItems([item('a', { trashedAt: '2026-12-02T10:00:00.000Z' })]);
    expect((await cache.items()).map((row) => row.id)).toEqual(['b']);
  });

  it('drops a record that is not a list row (corrupt, or from another schema) when reading', async () => {
    const { cache, stores, clock } = setup();
    stores.items.set('x', { key: 'x', seenAt: clock.now, value: { id: 'x', title: 5 } });
    stores.items.set('y', { key: 'y', seenAt: clock.now, value: 'nope' });
    await cache.recordItems([item('a')]);
    expect((await cache.items()).map((row) => row.id)).toEqual(['a']);
  });

  it('purges entries past the time to live when it opens, and never reads one that expired since', async () => {
    const { cache, clock } = setup();
    await cache.recordItems([item('old')]);
    await cache.replaceTags([tag('t1', 'x')]);
    clock.now += 13 * DAY;
    await cache.recordItems([item('fresh')]);
    clock.now += 2 * DAY;
    expect((await cache.items()).map((row) => row.id)).toEqual(['fresh']);
    expect(await cache.tags()).toEqual([]);

    const reopened = setup();
    reopened.stores.items.set('old', { key: 'old', seenAt: reopened.clock.now - 15 * DAY, value: item('old') });
    reopened.stores.items.set('new', { key: 'new', seenAt: reopened.clock.now - DAY, value: item('new') });
    await reopened.cache.open();
    expect([...reopened.stores.items.keys()]).toEqual(['new']);
  });

  it('keeps at most the cap, evicting the least recently confirmed rows first (LRU)', async () => {
    const { cache, clock } = setup({ maxItems: 3 });
    for (const id of ['a', 'b', 'c']) {
      clock.now += 1000;
      await cache.recordItems([item(id)]);
    }
    clock.now += 1000;
    await cache.recordItems([item('a')]); // confirmed again: now the freshest
    clock.now += 1000;
    await cache.recordItems([item('d')]);
    expect((await cache.items()).map((row) => row.id).sort()).toEqual(['a', 'c', 'd']);
  });

  it('replaces the collections and tags with the Hub snapshot', async () => {
    const { cache } = setup();
    await cache.replaceCollections([collection('c1'), collection('c2')]);
    await cache.replaceCollections([collection('c2'), collection('c3')]);
    expect((await cache.collections()).map((c) => c.id).sort()).toEqual(['c2', 'c3']);
    await cache.replaceTags([tag('t1', 'a'), tag('t2', 'b')]);
    await cache.replaceTags([tag('t2', 'b')]);
    expect((await cache.tags()).map((t) => t.name)).toEqual(['b']);
  });

  it('forgets chosen rows, all rows, and clears everything', async () => {
    const { cache } = setup();
    await cache.recordItems([item('a'), item('b'), item('c')]);
    await cache.forgetItems(['a']);
    expect((await cache.items()).map((row) => row.id).sort()).toEqual(['b', 'c']);
    await cache.forgetAllItems();
    expect(await cache.items()).toEqual([]);
    await cache.recordItems([item('z')]);
    await cache.replaceTags([tag('t', 'x')]);
    await cache.clear();
    expect(await cache.items()).toEqual([]);
    expect(await cache.tags()).toEqual([]);
  });

  it('does nothing once disposed: a write in flight at wipe time cannot bring data back', async () => {
    const { cache, backend } = setup();
    await cache.recordItems([item('a')]);
    cache.dispose();
    expect(await cache.recordItems([item('b')])).toBe(0);
    await cache.replaceTags([tag('t', 'x')]);
    expect(await cache.items()).toEqual([]);
    expect(backend.put).toHaveBeenCalledTimes(1);
  });
});
