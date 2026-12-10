import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SaveSphereItem } from '@dude-devtools/contracts/hub';
import { SaveSphereCacheService, SAVESPHERE_CACHE_BACKEND } from './savesphere-cache.service';
import { SAVESPHERE_COMMAND_SOURCE_PROVIDERS, SaveSphereCommandSource } from './savesphere-command-source';
import { SaveSphereHomeStore } from './savesphere-home.store';
import { SaveSphereReadCache } from './savesphere-read-cache';
import { SaveSphereStore } from './savesphere.store';
import { SaveSphereVaultStore, VAULT_CLIPBOARD } from './savesphere-vault.store';
import { SAVESPHERE_VAULT } from './savesphere-vault.token';
import { SAVESPHERE } from './savesphere.token';
import { createFakeCacheBackend } from './testing/fake-cache-backend';
import { createFakeSaveSpherePort, item } from './testing/fake-savesphere-port';
import { createFakeVaultPort, vaultSummary } from './testing/fake-vault-port';

/** A full vault session: unlock, list, open, search, reveal, copy, edit, rotate, destroy preview, lock. Returns the store. */
async function runVaultSession(store: SaveSphereVaultStore): Promise<void> {
  await store.refreshStatus();
  await store.unlock();
  await store.openItem('a');
  store.setSearchText('alice');
  await vi.advanceTimersByTimeAsync(300);
  store.reveal('password');
  await store.copyField('password');
  store.startEdit();
  await store.saveDraft(store.editDraft()!);
  store.armRotate();
  await store.confirmRotate();
  await store.startDestroy();
  await store.lock();
}

describe('the vault never persists or leaks plaintext (PD-156, PD-176)', () => {
  let clipboardValue = '';
  const setup = () => {
    TestBed.resetTestingModule();
    const vault = createFakeVaultPort();
    const cacheBackend = createFakeCacheBackend();
    const saveSphere = createFakeSaveSpherePort({
      listItems: async () => ({ items: [item('note-1')], nextCursor: null }),
      listNeedsReview: async () => ({ items: [], nextCursor: null }),
    });
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        { provide: SAVESPHERE_VAULT, useValue: vault },
        { provide: SAVESPHERE, useValue: saveSphere },
        { provide: SAVESPHERE_CACHE_BACKEND, useValue: cacheBackend.backend },
        { provide: VAULT_CLIPBOARD, useValue: { write: async (text: string) => void (clipboardValue = text), read: async () => clipboardValue } },
        ...SAVESPHERE_COMMAND_SOURCE_PROVIDERS,
      ],
    });
    return { vault, cacheBackend, saveSphere };
  };

  beforeEach(() => {
    vi.useFakeTimers();
    clipboardValue = '';
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  // The jsdom storages are shared by every spec of a run and other specs leave entries behind, so the claim is "the vault session added or changed nothing", not "the storage is empty".
  const snapshotOf = (storage: Storage): Record<string, string | null> => Object.fromEntries(Array.from({ length: storage.length }, (_, i) => storage.key(i)!).map((key) => [key, storage.getItem(key)]));

  it('writes nothing to localStorage, sessionStorage, IndexedDB, the cache storage, history state, the address, a cookie or the console', async () => {
    const { cacheBackend } = setup();
    const store = TestBed.inject(SaveSphereVaultStore);
    const router = TestBed.inject(Router);
    const navigate = vi.spyOn(router, 'navigate');
    const spies = [
      vi.spyOn(Storage.prototype, 'setItem'),
      vi.spyOn(Storage.prototype, 'removeItem'),
      vi.spyOn(Storage.prototype, 'clear'),
      vi.spyOn(History.prototype, 'pushState'),
      vi.spyOn(History.prototype, 'replaceState'),
      vi.spyOn(console, 'log'),
      vi.spyOn(console, 'info'),
      vi.spyOn(console, 'debug'),
      vi.spyOn(console, 'warn'),
      vi.spyOn(console, 'error'),
    ];
    const open = typeof indexedDB === 'undefined' ? null : vi.spyOn(IDBFactory.prototype, 'open');
    const cookie = vi.spyOn(Document.prototype, 'cookie', 'set');
    const hrefBefore = location.href;
    const localBefore = snapshotOf(localStorage);
    const sessionBefore = snapshotOf(sessionStorage);

    await runVaultSession(store);

    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expect(open?.mock.calls ?? []).toEqual([]);
    expect(cookie).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect(location.href).toBe(hrefBefore);
    expect(history.state).toBeNull();
    expect(cacheBackend.backend.put).not.toHaveBeenCalled();
    expect(cacheBackend.backend.readAll).not.toHaveBeenCalled();
    expect(snapshotOf(localStorage)).toEqual(localBefore);
    expect(snapshotOf(sessionStorage)).toEqual(sessionBefore);
  });

  it('the SaveSphere read cache refuses a vault item even if one were handed to it, and the vault never goes near it', async () => {
    const { cacheBackend } = setup();
    const cache = new SaveSphereReadCache(cacheBackend.backend);
    const disguised = ['credential', 'secure-note', 'id-record'].map((type, index) => ({ ...item(`v${index}`), type }) as unknown as SaveSphereItem);
    expect(await cache.recordItems(disguised)).toBe(0);
    expect(cacheBackend.backend.put).not.toHaveBeenCalled();

    const service = TestBed.inject(SaveSphereCacheService);
    const store = TestBed.inject(SaveSphereVaultStore);
    await runVaultSession(store);
    expect(service.cache()).toBeNull();
    expect(cacheBackend.backend.put).not.toHaveBeenCalled();
    expect(cacheBackend.stores.items.size).toBe(0);
  });

  it('the vault is not part of the SaveSphere list, search, palette or Home panels, and those never call the vault port', async () => {
    const { vault, saveSphere } = setup();
    const vaultStore = TestBed.inject(SaveSphereVaultStore);
    await vaultStore.refreshStatus();
    await vaultStore.unlock();
    expect(vaultStore.rows().length).toBeGreaterThan(0);
    vi.mocked(vault.listItems).mockClear();
    vi.mocked(vault.search).mockClear();
    vi.mocked(vault.status).mockClear();

    const source = TestBed.inject(SaveSphereCommandSource);
    const commands = source.commands();
    expect(commands.map((command) => `${command.id} ${command.title}`.toLowerCase()).join('\n')).not.toContain('vault');
    expect(commands.every((command) => command.kind === 'savesphere')).toBe(true);
    await source.searchCommands('Secret title', new AbortController().signal);
    expect(saveSphere.search).toHaveBeenCalledOnce();

    const list = TestBed.inject(SaveSphereStore);
    await list.refresh();
    const home = TestBed.inject(SaveSphereHomeStore);
    await home.load('recent', 5);
    await home.load('pinned', 5);
    await home.load('review', 5);
    const everythingShown = JSON.stringify([list.items(), home.section('recent')(), home.section('pinned')(), home.section('review')()]);
    expect(everythingShown).not.toContain('Secret title');
    expect(everythingShown).not.toContain('alice');

    expect(vault.listItems).not.toHaveBeenCalled();
    expect(vault.search).not.toHaveBeenCalled();
    expect(vault.status).not.toHaveBeenCalled();
    expect(vault.copyField).not.toHaveBeenCalled();
    expect(vaultSummary('x').title).toContain('Secret title');
  });

  it('after a lock nothing of the vault is left in any signal of the store', async () => {
    setup();
    const store = TestBed.inject(SaveSphereVaultStore);
    await runVaultSession(store);
    const snapshot = JSON.stringify([
      store.status(), store.rows(), store.selected(), store.revisions(), store.searchText(), store.revealed(), store.recovery(), store.destroy(), store.notice(),
      store.clipboardMessage(), store.error(), store.editor(),
    ]);
    for (const secret of ['Secret title', 'hunter2-secret', 'alice', 'RECOVERY-KEY', 'destroy-token-1']) expect(snapshot).not.toContain(secret);
    expect(clipboardValue).toBe('');
  });
});
