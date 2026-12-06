import { describe, expect, it, vi } from 'vitest';
import { fakeSaveSphereBridge } from '../platform/testing/fake-savesphere-bridge';
import { createDesktopSaveSphere, replicaIsAvailable } from './desktop-savesphere.adapter';
import { SaveSphereError } from './savesphere.port';

const setup = (initial = {}) => {
  const bridge = fakeSaveSphereBridge(initial);
  const port = createDesktopSaveSphere({ bridge: () => bridge, loadApplier: async () => ({ refreshStaleDerived: vi.fn(async () => 0) }) });
  return { bridge, port };
};

describe('desktop SaveSphere adapter (the port over the replica bridge)', () => {
  it('derives available from the replica status and follows pushed changes', async () => {
    const { bridge, port } = setup({ phase: 'category-off', categoryEnabled: false, enabled: false, confirmed: false });
    expect(port.kind).toBe('desktop');
    expect(port.available).toBe(false);
    await port.ready;
    expect(port.available).toBe(false);
    bridge.setStatus({ phase: 'idle', categoryEnabled: true, enabled: true, confirmed: true });
    bridge.emitStatus();
    expect(port.available).toBe(true);
    // enabled but not yet confirmed: the first-sync budget prompt has not been answered, so nothing is shown
    bridge.setStatus({ phase: 'needs-confirm', confirmed: false });
    bridge.emitStatus();
    expect(port.available).toBe(false);
    bridge.setStatus({ phase: 'offline', confirmed: true });
    bridge.emitStatus();
    expect(port.available).toBe(true);
    bridge.setStatus({ phase: 'unavailable' });
    bridge.emitStatus();
    expect(port.available).toBe(false);
  });

  it('is available from the first status the Agent answers', async () => {
    const { port } = setup();
    expect(port.available).toBe(false);
    await port.ready;
    expect(port.available).toBe(true);
    expect(replicaIsAvailable(null)).toBe(false);
  });

  it('lists with offset paging, reads, edits metadata and trashes and restores', async () => {
    const { bridge, port } = setup();
    await port.ready;
    for (const n of [1, 2, 3]) bridge.seedItem({ id: `n${n}`, title: `Note ${n}`, updatedAt: `2026-12-0${n}T10:00:00.000Z` });
    const first = await port.listItems({ limit: 2 });
    expect(first.items.map((i) => i.id)).toEqual(['n3', 'n2']);
    expect(first.nextCursor).toBe('2');
    const second = await port.listItems({ limit: 2, cursor: first.nextCursor! });
    expect(second.items.map((i) => i.id)).toEqual(['n1']);
    expect(second.nextCursor).toBeNull();

    const item = await port.getItem('n1');
    expect(item).not.toHaveProperty('syncState');
    await expect(port.getItem('missing')).rejects.toMatchObject({ kind: 'not-found' });

    const edited = await port.updateItem('n1', { basedOnRevision: item.revision, patch: { title: 'Renamed', tags: ['a'] } });
    expect(edited).toMatchObject({ status: 'applied', replicaState: 'pending', item: { title: 'Renamed', tags: ['a'] } });
    const same = await port.updateItem('n1', { basedOnRevision: item.revision, patch: { title: 'Renamed' } });
    expect(same.status).toBe('unchanged');
    await expect(port.updateItem('missing', { basedOnRevision: 1, patch: { title: 'x' } })).rejects.toMatchObject({ kind: 'not-found' });

    expect((await port.trashItem('n1')).trashedAt).not.toBeNull();
    expect((await port.listItems({ trashed: true })).items.map((i) => i.id)).toEqual(['n1']);
    expect((await port.restoreItem('n1')).trashedAt).toBeNull();
    const created = await port.createItem({ type: 'note', title: 'Fresh' });
    expect(created.title).toBe('Fresh');
  });

  it('searches and maps highlighted ranges to the Hub result shape', async () => {
    const { bridge, port } = setup();
    await port.ready;
    bridge.seedItem({ id: 'a', title: 'Garden plans' });
    const page = await port.search('garden', { limit: 5 });
    expect(page.nextOffset).toBeNull();
    expect(page.results[0]).toEqual({ item: expect.objectContaining({ id: 'a' }), score: 1, titleRanges: [{ start: 0, end: 6 }], snippet: null });
    expect(bridge.calls.find((c) => c.method === 'searchItems')?.params).toEqual({ q: 'garden', options: { limit: 5 } });
  });

  it('answers tags, collections (flat and as a tree), links, backlinks and attachments from the replica', async () => {
    const { bridge, port } = setup();
    await port.ready;
    bridge.seedItem({ id: 'a', tags: ['x'] });
    expect((await port.listTags()).tags).toEqual([expect.objectContaining({ name: 'x', itemCount: 1, id: 'local:x' })]);
    expect(await port.listLinks('a')).toEqual({ links: [] });
    expect(await port.listBacklinks('a')).toEqual({ links: [], nextCursor: null });
    expect(await port.listAttachments('a')).toEqual({ attachments: [] });
    expect(await port.collectionTree()).toEqual({ collections: [] });
  });

  it('keeps every Hub-only operation unavailable with a "needs the Hub" sentence and no capabilities', async () => {
    const { bridge, port } = setup();
    await port.ready;
    expect(port.capabilities).toEqual({ history: false, purge: false });
    const calls: Array<() => Promise<unknown>> = [
      () => port.history('a'), () => port.compareVersions('a', 'x', 'current'), () => port.restoreVersion('a', 'x'), () => port.getHistorySettings(),
      () => port.setHistorySettings({ keepAllDays: 90, dailyUntilDays: 365 }), () => port.trashSummary(), () => port.previewPurge(), () => port.purge({ confirmToken: 't' }),
      () => port.createItem({ type: 'file', file: { uploadId: 'u' } }), () => port.resolveReview('a'), () => port.createCollection({ name: 'n' }),
      () => port.renameTag('t', 'n'), () => port.createLink({ fromItemId: 'a', toItemId: 'b', kind: 'related' }), () => port.addAttachment('a', { uploadId: 'u' }),
      () => port.uploadFile(new File(['x'], 'x.txt')),
    ];
    for (const call of calls) {
      const error = await call().then(() => null, (e: unknown) => e);
      expect(error).toBeInstanceOf(SaveSphereError);
      expect(error).toMatchObject({ kind: 'unavailable', message: expect.stringContaining('needs the Hub') });
    }
    // none of them reached the Agent
    expect(bridge.calls.filter((c) => c.method !== 'status')).toEqual([]);
  });

  it('maps an Agent refusal and a thrown call to fixed sentences', async () => {
    const { bridge, port } = setup();
    await port.ready;
    bridge.listItems = () => Promise.resolve({ ok: false, error: { code: 'consent-required', message: 'secret detail' } });
    await expect(port.listItems()).rejects.toMatchObject({ kind: 'unavailable', reason: 'consent-required', message: expect.not.stringContaining('secret') });
    bridge.listItems = () => Promise.reject(new Error('ipc broke'));
    await expect(port.listItems()).rejects.toMatchObject({ kind: 'unreachable' });
  });

  it('refreshes stale derived data after the Hub changed documents', async () => {
    const bridge = fakeSaveSphereBridge();
    const refresh = vi.fn(async () => 0);
    const port = createDesktopSaveSphere({ bridge: () => bridge, loadApplier: async () => ({ refreshStaleDerived: refresh }) });
    await port.ready;
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    bridge.emitChanged({ source: 'local', docs: ['a'] });
    bridge.emitChanged({ source: 'sync', docs: ['a'] });
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
  });
});
