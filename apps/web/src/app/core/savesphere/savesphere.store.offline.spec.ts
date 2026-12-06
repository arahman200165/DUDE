import { TestBed } from '@angular/core/testing';
import { describe, expect, it, vi } from 'vitest';
import { SaveSphereCacheService } from './savesphere-cache.service';
import { OFFLINE_READ_ONLY, SaveSphereStore } from './savesphere.store';
import { SAVESPHERE } from './savesphere.token';
import { applied, createFakeSaveSpherePort, item } from './testing/fake-savesphere-port';

const setup = () => {
  localStorage.clear();
  TestBed.resetTestingModule();
  const port = createFakeSaveSpherePort();
  TestBed.configureTestingModule({ providers: [{ provide: SAVESPHERE, useValue: port }] });
  return { port, store: TestBed.inject(SaveSphereStore), cache: TestBed.inject(SaveSphereCacheService) };
};

describe('SaveSphereStore while it shows the cached copy (Milestone 875, chunk B; PD-172)', () => {
  it('is read-only: no write reaches the port and each says why in a fixed sentence', async () => {
    const { port, store, cache } = setup();
    expect(store.offline()).toBe(false);
    cache.setOffline(true);
    expect(store.offline()).toBe(true);

    expect(await store.createNote('x')).toBeNull();
    expect(store.notice()).toEqual({ kind: 'error', text: OFFLINE_READ_ONLY });
    await store.setPinned(item('a'), true);
    await store.trash(item('a'));
    expect(await store.renameTag({ id: 't', name: 'a', itemCount: 0, createdAt: '' }, 'b')).toBe(OFFLINE_READ_ONLY);
    expect(await store.createCollection('Name', null)).toBe(OFFLINE_READ_ONLY);

    expect(port.createItem).not.toHaveBeenCalled();
    expect(port.updateItem).not.toHaveBeenCalled();
    expect(port.trashItem).not.toHaveBeenCalled();
    expect(port.renameTag).not.toHaveBeenCalled();
    expect(port.createCollection).not.toHaveBeenCalled();
  });

  it('writes again once the Hub has answered a read', async () => {
    const { port, store, cache } = setup();
    cache.setOffline(true);
    cache.setOffline(false);
    await store.createNote('x');
    expect(port.createItem).toHaveBeenCalledTimes(1);
  });

  it('shows locally saved (never saved to Hub) for a desktop edit the Hub does not have yet', async () => {
    localStorage.clear();
    TestBed.resetTestingModule();
    const port = createFakeSaveSpherePort({
      kind: 'desktop',
      getItem: vi.fn(async (id: string) => item(id, { revision: 2 })),
      updateItem: vi.fn(async (id: string) => ({ ...applied(item(id, { revision: 2 }), { title: 'Renamed' }), replicaState: 'pending' as const })),
    });
    TestBed.configureTestingModule({ providers: [{ provide: SAVESPHERE, useValue: port }] });
    const store = TestBed.inject(SaveSphereStore);
    await store.openItem('a');
    store.editMetadata({ title: 'Renamed' });
    await vi.waitFor(() => expect(port.updateItem).toHaveBeenCalled());
    await vi.waitFor(() => expect(store.saveView()).toMatchObject({ label: 'locally saved', outstanding: 1 }));
  });
});
