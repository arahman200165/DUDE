import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { SaveSphereLocalChange } from '@dude-devtools/contracts';
import { LIVE_REFRESH_DELAY_MS, LIVE_REFRESH_MAX_WAIT_MS } from './savesphere-live-refresh';
import type { SaveSphereFailedOp, SaveSphereReplicaEvent, SaveSphereReplicaFacet } from './savesphere.port';
import { SaveSphereStore } from './savesphere.store';
import { SAVESPHERE } from './savesphere.token';
import { replicaStatus } from './testing/replica-fixtures';
import { applied, attachment, createFakeSaveSpherePort, item } from './testing/fake-savesphere-port';

const change = (patch: Partial<SaveSphereLocalChange> = {}): SaveSphereReplicaEvent => ({
  kind: 'changed', change: { source: 'sync', items: [], itemsTruncated: false, docs: [], state: false, outbox: false, blobs: false, ...patch },
});
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
};

type Mocked = Record<'listItems' | 'listNeedsReview' | 'collectionTree' | 'getItem' | 'listAttachments' | 'listLinks' | 'updateItem', Mock>;

function setup(overrides: Parameters<typeof createFakeSaveSpherePort>[0] = {}) {
  TestBed.resetTestingModule();
  const listeners = new Set<(event: SaveSphereReplicaEvent) => void>();
  const status = signal(replicaStatus());
  const failed: SaveSphereFailedOp[] = [];
  const facet = {
    status: status.asReadonly(),
    refreshStatus: vi.fn(async () => undefined),
    subscribe: vi.fn((listener: (event: SaveSphereReplicaEvent) => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    }),
    enable: vi.fn(), confirm: vi.fn(), disable: vi.fn(), wipe: vi.fn(), setBudget: vi.fn(),
    syncNow: vi.fn(async () => replicaStatus()),
    listFailedOps: vi.fn(async () => [...failed]),
    dismissOp: vi.fn(async (opId: string) => { failed.splice(failed.findIndex((op) => op.opId === opId), 1); }),
    saveStatus: vi.fn(async (_id: string) => ({ state: 'saved-to-hub' as const, outstanding: 0 })),
    readAttachment: vi.fn(),
  } satisfies SaveSphereReplicaFacet;
  const port = createFakeSaveSpherePort({ kind: 'desktop', replica: facet, capabilities: { history: false, purge: false, markReviewed: false, vault: false }, ...overrides });
  TestBed.configureTestingModule({ providers: [{ provide: SAVESPHERE, useValue: port }] });
  const store = TestBed.inject(SaveSphereStore);
  const emit = (event: SaveSphereReplicaEvent): void => { for (const l of [...listeners]) l(event); };
  return { port: port as unknown as Mocked, store, facet, emit, listeners, status, failed };
}

const pause = async (ms = LIVE_REFRESH_DELAY_MS): Promise<void> => { await vi.advanceTimersByTimeAsync(ms); };

describe('SaveSphereStore: live refresh from the local replica (Milestone 878, chunk B2)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('subscribes once and unsubscribes when the store is destroyed; a host without a replica subscribes to nothing', () => {
    const { store, listeners } = setup();
    expect(store.hostKind).toBe('desktop');
    expect(listeners.size).toBe(1);
    TestBed.resetTestingModule();
    expect(listeners.size).toBe(0);

    const plain = createFakeSaveSpherePort();
    TestBed.configureTestingModule({ providers: [{ provide: SAVESPHERE, useValue: plain }] });
    const hub = TestBed.inject(SaveSphereStore);
    expect(hub.replicaStatus()).toBeNull();
    expect(hub.replicaNotice()).toBeNull();
  });

  it('a burst of events reloads the list, Needs review and facets once, after the pause', async () => {
    const { port, store, emit } = setup();
    await store.loadList();
    await store.loadNeedsReview();
    await store.loadFacets();
    port.listItems.mockClear();
    port.listNeedsReview.mockClear();
    port.collectionTree.mockClear();
    for (let i = 0; i < 20; i++) {
      emit(change({ items: [`i${i}`] }));
      await pause(50);
    }
    expect(port.listItems).not.toHaveBeenCalled();
    await pause();
    expect(port.listItems).toHaveBeenCalledTimes(1);
    expect(port.listNeedsReview).toHaveBeenCalledTimes(1);
    expect(port.collectionTree).toHaveBeenCalledTimes(1);
  });

  it('an unbroken burst still refreshes by the ceiling, so a long editing session is not starved', async () => {
    const { port, store, emit } = setup();
    await store.loadList();
    port.listItems.mockClear();
    for (let elapsed = 0; elapsed <= LIVE_REFRESH_MAX_WAIT_MS; elapsed += 100) {
      emit(change({ items: ['a'] }));
      await pause(100);
    }
    expect(port.listItems).toHaveBeenCalled();
  });

  it('does not load a list nobody opened, and keeps what is shown while and if the silent reload fails', async () => {
    const { port, store, emit } = setup();
    emit(change({ items: ['a'] }));
    await pause();
    expect(port.listItems).not.toHaveBeenCalled();

    port.listItems.mockResolvedValueOnce({ items: [item('a'), item('b')], nextCursor: null });
    await store.loadList();
    const gate = deferred<{ items: ReturnType<typeof item>[]; nextCursor: string | null }>();
    port.listItems.mockReturnValueOnce(gate.promise);
    emit(change({ items: ['a'] }));
    await pause();
    expect(store.listStatus()).toBe('loaded');
    expect(store.items().map((i) => i.id)).toEqual(['a', 'b']);
    gate.resolve({ items: [item('b'), item('c')], nextCursor: null });
    await pause(0);
    expect(store.items().map((i) => i.id)).toEqual(['b', 'c']);

    port.listItems.mockRejectedValueOnce(new Error('down'));
    emit(change({ items: ['c'] }));
    await pause();
    expect(store.listStatus()).toBe('loaded');
    expect(store.listError()).toBeNull();
    expect(store.items().map((i) => i.id)).toEqual(['b', 'c']);
  });

  it('a slow older answer never overwrites a newer one', async () => {
    const { port, store, emit } = setup();
    await store.loadList();
    const slow = deferred<{ items: ReturnType<typeof item>[]; nextCursor: string | null }>();
    port.listItems.mockReturnValueOnce(slow.promise);
    emit(change({ items: ['a'] }));
    await pause();
    port.listItems.mockResolvedValueOnce({ items: [item('fresh')], nextCursor: null });
    emit(change({ items: ['a'] }));
    await pause();
    expect(store.items().map((i) => i.id)).toEqual(['fresh']);
    slow.resolve({ items: [item('stale')], nextCursor: null });
    await pause(0);
    expect(store.items().map((i) => i.id)).toEqual(['fresh']);
  });

  it('keeps as many rows as were shown so a loaded page does not vanish', async () => {
    const { port, store, emit } = setup();
    const rows = Array.from({ length: 120 }, (_, i) => item(`n${i}`));
    port.listItems.mockResolvedValueOnce({ items: rows.slice(0, 50), nextCursor: '50' });
    await store.loadList();
    port.listItems.mockResolvedValueOnce({ items: rows.slice(50, 120), nextCursor: null });
    await store.loadMore();
    expect(store.items()).toHaveLength(120);
    port.listItems.mockClear();
    emit(change({ items: ['n1'] }));
    await pause();
    expect(port.listItems).toHaveBeenCalledWith(expect.objectContaining({ limit: 120 }));
  });

  describe('the open item', () => {
    it('takes the replica row when a sync changed it, and not for this window\'s own writes', async () => {
      const { port, store, emit } = setup();
      await store.openItem('a');
      port.getItem.mockClear();
      emit(change({ source: 'local', items: ['a'] }));
      await pause();
      expect(port.getItem).not.toHaveBeenCalled();
      port.getItem.mockResolvedValueOnce(item('a', { title: 'From the Hub', revision: 5 }));
      emit(change({ source: 'sync', items: ['a'] }));
      await pause();
      expect(store.detailItem()).toMatchObject({ title: 'From the Hub', revision: 5 });
    });

    it('ignores a sync change that names other items', async () => {
      const { port, store, emit } = setup();
      await store.openItem('a');
      port.getItem.mockClear();
      emit(change({ source: 'sync', items: ['other'] }));
      await pause();
      expect(port.getItem).not.toHaveBeenCalled();
    });

    it('waits while this window has an edit in flight, then takes the replica row once it settled', async () => {
      const gate = deferred<ReturnType<typeof applied> & { replicaState: 'pending' }>();
      const { port, store, emit } = setup({ updateItem: vi.fn(() => gate.promise) });
      await store.openItem('a');
      store.editMetadata({ title: 'Mine' });
      port.getItem.mockClear();
      port.getItem.mockResolvedValueOnce(item('a', { title: 'Theirs', revision: 9 }));
      emit(change({ source: 'sync', items: ['a'] }));
      await pause();
      expect(port.getItem).not.toHaveBeenCalled();
      expect(store.detailItem()?.title).toBe('Mine');
      gate.resolve({ ...applied(item('a'), { title: 'Mine' }), replicaState: 'pending' });
      await pause(0);
      expect(port.getItem).toHaveBeenCalledTimes(1);
      expect(store.detailItem()?.title).toBe('Theirs');
    });

    it('a slow answer for an item that was closed is dropped', async () => {
      const gate = deferred<ReturnType<typeof item>>();
      const { port, store, emit } = setup();
      await store.openItem('a');
      port.getItem.mockReturnValueOnce(gate.promise);
      emit(change({ source: 'sync', items: ['a'] }));
      await pause();
      store.closeItem();
      gate.resolve(item('a', { title: 'late' }));
      await pause(0);
      expect(store.detailItem()).toBeNull();
    });

    it('reloads only the attachments when bytes arrived, and links too when the Hub changed the item', async () => {
      const { port, store, emit } = setup();
      await store.openItem('a');
      port.listAttachments.mockClear();
      port.listLinks.mockClear();
      port.listAttachments.mockResolvedValueOnce({ attachments: [attachment('f1', { itemId: 'a' })] } as never);
      emit(change({ source: 'sync', blobs: true }));
      await pause();
      expect(port.listAttachments).toHaveBeenCalledTimes(1);
      expect(port.listLinks).not.toHaveBeenCalled();
      expect(store.attachments().data.map((a) => a.id)).toEqual(['f1']);
      emit(change({ source: 'sync', items: ['a'] }));
      await pause();
      expect(port.listLinks).toHaveBeenCalledTimes(1);
    });
  });

  describe('the metadata chip', () => {
    it('moves from locally saved to saved to Hub without reopening the item', async () => {
      const { port, store, facet, emit } = setup({
        getItem: vi.fn(async (id: string) => item(id, { revision: 2 })),
        updateItem: vi.fn(async (id: string) => ({ ...applied(item(id, { revision: 2 }), { title: 'Renamed' }), replicaState: 'pending' as const })),
      });
      await store.openItem('a');
      store.editMetadata({ title: 'Renamed' });
      await vi.waitFor(() => expect(port.updateItem).toHaveBeenCalled());
      await vi.waitFor(() => expect(store.saveView().label).toBe('locally saved'));
      facet.saveStatus.mockResolvedValueOnce({ state: 'pending-upload' as never, outstanding: 1 });
      emit({ kind: 'status', status: replicaStatus({ phase: 'syncing' }) });
      await pause();
      expect(store.saveView().label).toBe('pending upload');
      emit({ kind: 'status', status: replicaStatus() });
      await pause();
      expect(store.saveView().label).toBe('saved to Hub');
    });

    it('does not overwrite a failed local save or an edit in flight', async () => {
      const { port, store, facet, emit } = setup({ updateItem: vi.fn(async () => { throw new Error('nope'); }) });
      await store.openItem('a');
      store.editMetadata({ title: 'x' });
      await vi.waitFor(() => expect(port.updateItem).toHaveBeenCalled());
      await vi.waitFor(() => expect(store.saveView().label).toBe('failed'));
      facet.saveStatus.mockClear();
      emit({ kind: 'status', status: replicaStatus() });
      await pause();
      expect(facet.saveStatus).not.toHaveBeenCalled();
      expect(store.saveView().label).toBe('failed');
    });
  });

  describe('refused changes and sync', () => {
    const op = (id: string): SaveSphereFailedOp => ({ opId: id, itemId: 'a', type: 'item.update', reason: 'stale-revision', createdAt: '2026-12-06T10:00:00.000Z' });

    it('reads refused changes on an outbox change, and dismissing one removes it and reloads', async () => {
      const { store, facet, emit, failed, port } = setup();
      failed.push(op('o1'), op('o2'));
      emit(change({ source: 'local', outbox: true }));
      await pause();
      expect(store.failedOps().data.map((o) => o.opId)).toEqual(['o1', 'o2']);
      await store.loadList();
      port.listItems.mockClear();
      await store.dismissFailedOp('o1');
      expect(facet.dismissOp).toHaveBeenCalledWith('o1');
      expect(store.failedOps().data.map((o) => o.opId)).toEqual(['o2']);
      expect(store.notice()).toEqual({ kind: 'info', text: 'Dismissed.' });
      expect(port.listItems).toHaveBeenCalled();
    });

    it('Retry asks the replica to sync now and says so; a failure is a fixed sentence', async () => {
      const { store, facet } = setup();
      await store.retrySync();
      expect(facet.syncNow).toHaveBeenCalledTimes(1);
      expect(store.notice()?.kind).toBe('info');
      facet.syncNow.mockRejectedValueOnce(new Error('internal secret'));
      await store.retrySync();
      expect(store.notice()).toMatchObject({ kind: 'error' });
      expect(store.notice()?.text).not.toContain('secret');
    });

    it('the desktop notice follows the status: offline says edits are saved and will upload', async () => {
      const { store, status } = setup();
      expect(store.replicaNotice()).toBeNull();
      status.set(replicaStatus({ phase: 'offline' }));
      expect(store.replicaNotice()).toEqual({ kind: 'info', text: 'Offline — your edits are saved on this device and will upload when reconnected.' });
    });

    it('the desktop cannot mark reviewed (a Hub route), the Hub web build can', () => {
      expect(setup().store.canMarkReviewed).toBe(false);
      TestBed.resetTestingModule();
      TestBed.configureTestingModule({ providers: [{ provide: SAVESPHERE, useValue: createFakeSaveSpherePort() }] });
      expect(TestBed.inject(SaveSphereStore).canMarkReviewed).toBe(true);
    });
  });
});
