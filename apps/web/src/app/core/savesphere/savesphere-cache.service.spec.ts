import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import { SAVESPHERE_CACHE_BACKEND, SaveSphereCacheService } from './savesphere-cache.service';
import { item } from './testing/fake-savesphere-port';
import { createFakeCacheBackend } from './testing/fake-cache-backend';

function setup(stored?: boolean) {
  localStorage.clear();
  if (stored !== undefined) localStorage.setItem('dude-devtools:v1:__device__:saveSphereReadCache', JSON.stringify(stored));
  TestBed.resetTestingModule();
  const fake = createFakeCacheBackend();
  TestBed.configureTestingModule({ providers: [{ provide: SAVESPHERE_CACHE_BACKEND, useValue: fake.backend }] });
  return { ...fake, service: TestBed.inject(SaveSphereCacheService) };
}

describe('SaveSphereCacheService (Milestone 875, chunk B)', () => {
  beforeEach(() => localStorage.clear());

  it('is off by default: no cache, and the untouched default leaves nothing in storage', () => {
    const { service } = setup();
    TestBed.tick();
    expect(service.enabled()).toBe(false);
    expect(service.cache()).toBeNull();
    expect(localStorage.getItem('dude-devtools:v1:__device__:saveSphereReadCache')).toBeNull();
  });

  it('gives a cache once the owner opts in and persists the choice for this browser', async () => {
    const { service } = setup();
    service.enabled.set(true);
    TestBed.tick();
    const cache = service.cache();
    expect(cache).not.toBeNull();
    expect(service.cache()).toBe(cache);
    expect(localStorage.getItem('dude-devtools:v1:__device__:saveSphereReadCache')).toBe('true');
  });

  it('wipes the database and drops the cache when the owner turns it off', async () => {
    const { service, state } = setup(true);
    TestBed.tick();
    const cache = service.cache()!;
    await cache.recordItems([item('a')]);
    service.setOffline(true);
    const before = state.destroyed;
    service.enabled.set(false);
    TestBed.tick();
    await Promise.resolve();
    expect(state.destroyed).toBeGreaterThan(before);
    expect(service.cache()).toBeNull();
    expect(service.offline()).toBe(false);
    expect(await cache.recordItems([item('b')])).toBe(0);
  });

  it('wipe is idempotent and never throws, even when the backend fails', async () => {
    const { service, backend } = setup(true);
    TestBed.tick();
    const first = service.cache();
    await service.wipe();
    await service.wipe();
    expect(service.cache()).not.toBe(first);
    (backend.destroy as unknown as { mockRejectedValueOnce(error: Error): void }).mockRejectedValueOnce(new Error('blocked'));
    await expect(service.wipe()).resolves.toBeUndefined();
  });

  it('"Clear cached copy now" empties the cache and keeps the setting on', async () => {
    const { service, stores } = setup(true);
    TestBed.tick();
    await service.cache()!.recordItems([item('a')]);
    expect(stores.items.size).toBe(1);
    await service.clearNow();
    expect(stores.items.size).toBe(0);
    expect(service.enabled()).toBe(true);
  });
});
