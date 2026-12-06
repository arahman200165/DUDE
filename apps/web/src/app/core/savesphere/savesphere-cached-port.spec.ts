import { describe, expect, it, vi } from 'vitest';
import { withSaveSphereReadCache, type SaveSphereCacheController } from './savesphere-cached-port';
import { SaveSphereReadCache } from './savesphere-read-cache';
import { SaveSphereError } from './savesphere.port';
import { applied, collection, createFakeSaveSpherePort, hit, item, tag, treeNode } from './testing/fake-savesphere-port';
import { createFakeCacheBackend } from './testing/fake-cache-backend';

const unreachable = (): SaveSphereError => new SaveSphereError('unreachable', 'down');
const flush = async (): Promise<void> => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

function setup(overrides: Parameters<typeof createFakeSaveSpherePort>[0] = {}, enabled = true) {
  const fake = createFakeCacheBackend();
  const cache = new SaveSphereReadCache(fake.backend);
  const offline: boolean[] = [];
  const controller: SaveSphereCacheController = {
    cache: () => (enabled ? cache : null),
    setOffline: (value) => void offline.push(value),
    wipe: vi.fn(async () => {
      cache.dispose();
      await fake.backend.destroy();
    }),
  };
  const inner = createFakeSaveSpherePort(overrides);
  const port = withSaveSphereReadCache(inner, controller);
  return { ...fake, cache, controller, inner, port, offline };
}

describe('withSaveSphereReadCache (Milestone 875, chunk B; PD-172)', () => {
  it('passes Hub answers through, refreshes the cache write-behind and says it is online', async () => {
    const { port, cache, offline } = setup({ listItems: vi.fn(async () => ({ items: [item('a'), item('v', { type: 'credential' } as never)], nextCursor: null })) });
    const page = await port.listItems({ limit: 50 });
    expect(page.items).toHaveLength(2);
    await flush();
    expect((await cache.items()).map((row) => row.id)).toEqual(['a']);
    expect(offline).toEqual([false]);
  });

  it('serves the cached list when the Hub is unreachable, marks it offline and has no next page', async () => {
    let down = false;
    const { port, offline } = setup({
      listItems: vi.fn(async () => {
        if (down) throw unreachable();
        return { items: [item('a', { pinned: true }), item('b')], nextCursor: 'more' };
      }),
    });
    await port.listItems({ limit: 50 });
    await flush();
    down = true;
    const page = await port.listItems({ limit: 50, pinned: true });
    expect(page.items.map((row) => row.id)).toEqual(['a']);
    expect(page.nextCursor).toBeNull();
    expect(offline.at(-1)).toBe(true);
  });

  it('rethrows when the cache is off, empty, or the request is a later page or the trash', async () => {
    const down = { listItems: vi.fn(async () => { throw unreachable(); }) };
    await expect(setup(down, false).port.listItems()).rejects.toMatchObject({ kind: 'unreachable' });
    await expect(setup(down).port.listItems()).rejects.toMatchObject({ kind: 'unreachable' });

    let fail = false;
    const warm = setup({ listItems: vi.fn(async () => { if (fail) throw unreachable(); return { items: [item('a')], nextCursor: null }; }) });
    await warm.port.listItems();
    await flush();
    fail = true;
    await expect(warm.port.listItems({ cursor: 'next' })).rejects.toMatchObject({ kind: 'unreachable' });
    await expect(warm.port.listItems({ trashed: true })).rejects.toMatchObject({ kind: 'unreachable' });
    expect(warm.offline).not.toContain(true);
  });

  it('never serves the cache for an answer from the Hub that is not "unreachable"', async () => {
    let error: SaveSphereError | null = null;
    const { port, offline } = setup({ listItems: vi.fn(async () => { if (error) throw error; return { items: [item('a')], nextCursor: null }; }) });
    await port.listItems();
    await flush();
    for (const kind of ['rejected', 'conflict', 'incompatible', 'transferred', 'not-found'] as const) {
      error = new SaveSphereError(kind, kind);
      await expect(port.listItems()).rejects.toMatchObject({ kind });
    }
    expect(offline).not.toContain(true);
  });

  it('wipes the cache on a 401 from any SaveSphere call and still throws the error', async () => {
    const unauthorized = new SaveSphereError('unauthorized', 'expired');
    for (const call of [
      (p: ReturnType<typeof setup>['port']) => p.listItems(),
      (p: ReturnType<typeof setup>['port']) => p.getItem('a'),
      (p: ReturnType<typeof setup>['port']) => p.trashItem('a'),
      (p: ReturnType<typeof setup>['port']) => p.search('x'),
      (p: ReturnType<typeof setup>['port']) => p.listTags(),
    ]) {
      const { port, controller, cache, state } = setup({
        listItems: vi.fn(async () => { throw unauthorized; }), getItem: vi.fn(async () => { throw unauthorized; }), trashItem: vi.fn(async () => { throw unauthorized; }),
        search: vi.fn(async () => { throw unauthorized; }), listTags: vi.fn(async () => { throw unauthorized; }),
      });
      await cache.recordItems([item('a')]);
      await expect(call(port)).rejects.toBe(unauthorized);
      expect(controller.wipe).toHaveBeenCalledTimes(1);
      expect(state.destroyed).toBe(1);
      expect(await cache.items()).toEqual([]);
    }
  });

  it('does not wipe for a 5xx or a refusal', async () => {
    const { port, controller } = setup({ trashItem: vi.fn(async () => { throw new SaveSphereError('rejected', 'no'); }) });
    await expect(port.trashItem('a')).rejects.toBeInstanceOf(SaveSphereError);
    expect(controller.wipe).not.toHaveBeenCalled();
  });

  it('swallows a cache failure: the Hub answer still arrives', async () => {
    const { port, state } = setup({ listItems: vi.fn(async () => ({ items: [item('a')], nextCursor: null })) });
    state.failWith = new Error('quota');
    await expect(port.listItems()).resolves.toMatchObject({ items: [{ id: 'a' }] });
    await flush();
  });

  it('serves Needs review, the collection tree and the tags offline', async () => {
    let down = false;
    const { port } = setup({
      listNeedsReview: vi.fn(async () => { if (down) throw unreachable(); return { items: [item('r', { needsReview: true })], nextCursor: null }; }),
      collectionTree: vi.fn(async () => { if (down) throw unreachable(); return { collections: [treeNode('n', [treeNode('n1', [], { parentId: 'n' })])] }; }),
      listTags: vi.fn(async () => { if (down) throw unreachable(); return { tags: [tag('t', 'money', 2)] }; }),
    });
    await port.listNeedsReview();
    await port.collectionTree();
    await port.listTags();
    await flush();
    down = true;
    expect((await port.listNeedsReview()).items.map((row) => row.id)).toEqual(['r']);
    const tree = await port.collectionTree();
    expect(tree.collections[0]!.children.map((node) => node.id)).toEqual(['n1']);
    expect((await port.listTags()).tags.map((t) => t.name)).toEqual(['money']);
  });

  it('turns search into a title and tag filter of the cache when the Hub is down', async () => {
    let down = false;
    const { port, offline } = setup({
      listItems: vi.fn(async () => ({ items: [item('a', { title: 'Budget plan' }), item('b', { title: 'Trip' })], nextCursor: null })),
      search: vi.fn(async () => { if (down) throw unreachable(); return { results: [hit(item('a'))], nextOffset: null }; }),
    });
    await port.listItems();
    await flush();
    await port.search('budget');
    down = true;
    const result = await port.search('budget');
    expect(result.results.map((h) => h.item.id)).toEqual(['a']);
    expect(result.results[0]!.snippet).toBeNull();
    expect(offline.at(-1)).toBe(true);
  });

  it('keeps the cache in step with this browser\'s own writes and forgets everything after a purge', async () => {
    const { port, cache } = setup({
      createItem: vi.fn(async () => item('new')),
      updateItem: vi.fn(async (id: string) => applied(item(id), { title: 'Renamed' })),
      trashItem: vi.fn(async (id: string) => item(id, { trashedAt: '2026-12-02T10:00:00.000Z' })),
      purge: vi.fn(async () => ({ purged: 1, attachments: 0, linksDemoted: 0, linksRemoved: 0, blobsDeleted: 0, bytesFreed: 0, blobsDeferred: 0 })),
    });
    await port.createItem({ type: 'note' });
    await port.updateItem('x', { basedOnRevision: 1, patch: { title: 'Renamed' } });
    await flush();
    expect((await cache.items()).map((row) => `${row.id}:${row.title}`).sort()).toEqual(['new:Title new', 'x:Renamed']);
    await port.trashItem('x');
    await flush();
    expect((await cache.items()).map((row) => row.id)).toEqual(['new']);
    await port.purge({ confirmToken: 't' });
    await flush();
    expect(await cache.items()).toEqual([]);
  });

  it('is a no-op wrapper while the cache is off: nothing is read or written', async () => {
    const { port, backend } = setup({ listItems: vi.fn(async () => ({ items: [item('a')], nextCursor: null })) }, false);
    await port.listItems();
    await flush();
    expect(backend.put).not.toHaveBeenCalled();
    expect(backend.readAll).not.toHaveBeenCalled();
  });

  it('keeps kind and available of the inner port', () => {
    const { port } = setup();
    expect(port.kind).toBe('hub-web');
    expect(port.available).toBe(true);
    expect(collection('x').id).toBe('x');
  });
});
