import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DESTROY_PHRASE, DESTROY_TOKEN_TTL_MS } from './savesphere-vault';
import { SaveSphereVaultStore, VAULT_CLIPBOARD } from './savesphere-vault.store';
import { SAVESPHERE_VAULT } from './savesphere-vault.token';
import { SaveSphereError } from './savesphere.port';
import { createFakeVaultPort, vaultStatus } from './testing/fake-vault-port';

/**
 * The vault's confirmation boundary (Destructive-Action Contract; consequence class database-write and filesystem-write for destroy; PD-175): nothing destroys,
 * rotates, creates or unlocks except a deliberate, previewed or armed step, and the destroy token is single use. Part of `npm run test:high-consequence`.
 */
function setup(overrides: Parameters<typeof createFakeVaultPort>[0] = {}) {
  TestBed.resetTestingModule();
  const port = createFakeVaultPort(overrides);
  TestBed.configureTestingModule({ providers: [{ provide: SAVESPHERE_VAULT, useValue: port }, { provide: VAULT_CLIPBOARD, useValue: { write: async () => undefined } }] });
  return { port, store: TestBed.inject(SaveSphereVaultStore) };
}

const mutating = (port: ReturnType<typeof createFakeVaultPort>) => [port.create, port.unlock, port.unlockWithRecovery, port.rotate, port.destroy, port.createItem, port.updateItem, port.trashItem];

describe('vault confirmation boundary (Milestone 883, chunk B2)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    TestBed.inject(SaveSphereVaultStore).clear();
    vi.useRealTimers();
  });

  it('opening the page (a status read, focus, a poll) never creates, unlocks, rotates or destroys', async () => {
    const { port, store } = setup({ status: vi.fn(async () => vaultStatus({ state: 'locked', autoLockAt: null })) });
    await store.refreshStatus();
    await vi.advanceTimersByTimeAsync(60_000);
    for (const method of mutating(port)) expect(method).not.toHaveBeenCalled();
  });

  describe('destroy', () => {
    it('opening only previews: the Hub is asked for the preview and nothing is destroyed', async () => {
      const { port, store } = setup();
      await store.refreshStatus();
      await store.startDestroy();
      expect(port.previewDestroy).toHaveBeenCalledOnce();
      expect(port.destroy).not.toHaveBeenCalled();
      expect(store.destroy()).toMatchObject({ phase: 'ready', counts: { items: 2 } });
    });

    it('is impossible without a fresh preview', async () => {
      const { port, store } = setup();
      await store.confirmDestroy();
      store.setDestroyPhrase(DESTROY_PHRASE);
      await store.confirmDestroy();
      expect(port.destroy).not.toHaveBeenCalled();
      expect(store.destroy().phase).toBe('closed');
    });

    it('is impossible without the exact typed phrase', async () => {
      const { port, store } = setup();
      await store.startDestroy();
      await store.confirmDestroy();
      for (const phrase of ['', 'destroy', 'DESTROY VAULT', 'destroy the vault']) {
        store.setDestroyPhrase(phrase);
        await store.confirmDestroy();
      }
      expect(port.destroy).not.toHaveBeenCalled();
      expect(store.destroy().phase).toBe('ready');
    });

    it('sends the preview token once, and only once, when the phrase is typed', async () => {
      const { port, store } = setup();
      await store.startDestroy();
      store.setDestroyPhrase(DESTROY_PHRASE);
      const first = store.confirmDestroy();
      await store.confirmDestroy();
      await first;
      await store.confirmDestroy();
      expect(port.destroy).toHaveBeenCalledOnce();
      expect(port.destroy).toHaveBeenCalledWith('destroy-token-1');
      expect(store.destroy()).toMatchObject({ phase: 'done', token: null });
    });

    it('does not send a preview older than 60 seconds (that would only spend the token) and asks for a new preview', async () => {
      const { port, store } = setup();
      await store.startDestroy();
      store.setDestroyPhrase(DESTROY_PHRASE);
      await vi.advanceTimersByTimeAsync(DESTROY_TOKEN_TTL_MS);
      await store.confirmDestroy();
      expect(port.destroy).not.toHaveBeenCalled();
      expect(store.destroy()).toMatchObject({ phase: 'failed', token: null });
      expect(store.destroy().error?.message).toMatch(/Preview again/);
    });

    it('a refused destroy ends in failed with no token; the retry needs a new preview and a new phrase', async () => {
      const { port, store } = setup({ destroy: vi.fn(async () => { throw new SaveSphereError('rejected', 'x', 'confirmation-required', 403); }) });
      await store.startDestroy();
      store.setDestroyPhrase(DESTROY_PHRASE);
      await store.confirmDestroy();
      expect(store.destroy()).toMatchObject({ phase: 'failed', token: null });
      await store.confirmDestroy();
      expect(port.destroy).toHaveBeenCalledOnce();
      await store.startDestroy();
      expect(store.destroy()).toMatchObject({ phase: 'ready', phrase: '' });
      await store.confirmDestroy();
      expect(port.destroy).toHaveBeenCalledOnce();
    });

    it('a cancelled password prompt on the preview sends nothing to destroy', async () => {
      const { port, store } = setup({ previewDestroy: vi.fn(async () => { throw new SaveSphereError('rejected', 'Your password was not confirmed, so nothing was changed.', 'step-up-required', 403); }) });
      await store.startDestroy();
      store.setDestroyPhrase(DESTROY_PHRASE);
      await store.confirmDestroy();
      expect(port.destroy).not.toHaveBeenCalled();
      expect(store.destroy().phase).toBe('failed');
    });

    it('locking drops a pending preview and its token', async () => {
      const { port, store } = setup();
      await store.refreshStatus();
      await store.unlock();
      await store.startDestroy();
      await store.lock();
      expect(store.destroy()).toMatchObject({ phase: 'closed', token: null });
      store.setDestroyPhrase(DESTROY_PHRASE);
      await store.confirmDestroy();
      expect(port.destroy).not.toHaveBeenCalled();
    });

    it('success clears everything the page held', async () => {
      const { store } = setup();
      await store.refreshStatus();
      await store.unlock();
      await store.openItem('a');
      await store.startDestroy();
      store.setDestroyPhrase(DESTROY_PHRASE);
      await store.confirmDestroy();
      expect(store.selected()).toBeNull();
      expect(store.rows()).toEqual([]);
      expect(store.destroy().phase).toBe('done');
    });
  });

  describe('rotate', () => {
    it('does nothing until the explanation is armed, then runs once and shows the new key in the one-time panel', async () => {
      const { port, store } = setup();
      await store.refreshStatus();
      await store.unlock();
      await store.confirmRotate();
      expect(port.rotate).not.toHaveBeenCalled();
      store.armRotate();
      await store.confirmRotate();
      await store.confirmRotate();
      expect(port.rotate).toHaveBeenCalledOnce();
      expect(store.recovery()).toMatchObject({ phase: 'shown', origin: 'rotate', key: 'NEW-RECOVERY-KEY-9999' });
      expect(store.rotateArmed()).toBe(false);
    });

    it('cancelling disarms it, and a locked vault cannot be armed', async () => {
      const { port, store } = setup({ status: vi.fn(async () => vaultStatus({ state: 'locked', autoLockAt: null })) });
      await store.refreshStatus();
      store.armRotate();
      expect(store.rotateArmed()).toBe(false);
      await store.unlock();
      store.armRotate();
      store.cancelRotate();
      await store.confirmRotate();
      expect(port.rotate).not.toHaveBeenCalled();
    });
  });

  describe('create and unlock', () => {
    it('create and unlock run only on their own explicit calls, never from the other', async () => {
      const { port, store } = setup({ status: vi.fn(async () => vaultStatus({ state: 'none', autoLockAt: null, items: 0 })) });
      await store.refreshStatus();
      expect(port.create).not.toHaveBeenCalled();
      await store.unlock();
      expect(port.unlock).toHaveBeenCalledOnce();
      await store.createVault();
      expect(port.create).toHaveBeenCalledOnce();
    });

    it('a second click while a request is in flight does not send a second request', async () => {
      let release!: () => void;
      const { port, store } = setup({
        status: vi.fn(async () => vaultStatus({ state: 'locked', autoLockAt: null })),
        unlock: vi.fn(() => new Promise((resolve) => { release = () => resolve(vaultStatus()); })),
      });
      await store.refreshStatus();
      const first = store.unlock();
      await store.unlock();
      release();
      await first;
      expect(port.unlock).toHaveBeenCalledOnce();
    });
  });
});
