import { Injectable, InjectionToken, effect, inject, signal, untracked } from '@angular/core';
import { PersistenceService } from '../persistence/persistence.service';
import { createIdbCacheBackend } from './savesphere-cache-idb';
import type { SaveSphereCacheController } from './savesphere-cached-port';
import { SaveSphereReadCache, type SaveSphereCacheBackend } from './savesphere-read-cache';

/** The storage behind the cache; null where this browser has no IndexedDB. Overridden in specs with an in-memory fake. */
export const SAVESPHERE_CACHE_BACKEND = new InjectionToken<SaveSphereCacheBackend | null>('DUDE-DevTools SaveSphere cache backend', {
  providedIn: 'root',
  factory: () => (typeof indexedDB === 'undefined' ? null : createIdbCacheBackend()),
});

/**
 * Owner of the opt-in SaveSphere read cache on this browser (Milestone 875, chunk B; PD-172). The setting `__device__:saveSphereReadCache` is `local-only`,
 * off by default and writes nothing until the owner turns it on. While it is off there is no cache: `cache()` is null and nothing is read or written. Turning it
 * off wipes the database. `wipe()` is what sign-out, the device reset and a 401 call; it disposes the live cache first so a write already in flight cannot
 * bring data back, then deletes the database, and it never throws. `offline` is true while what the list shows came from the cache instead of the Hub.
 */
@Injectable({ providedIn: 'root' })
export class SaveSphereCacheService implements SaveSphereCacheController {
  private readonly backend = inject(SAVESPHERE_CACHE_BACKEND);

  /** `__device__:saveSphereReadCache`: this browser only, never synced, default off. */
  readonly enabled = inject(PersistenceService).signal('__device__', 'saveSphereReadCache', 'local', false, { writeDefault: false });
  /** True while the list on screen is a cached copy (the page then says so and is read-only). */
  readonly offline = signal(false);
  /** False where there is nowhere to keep a cache; the setting is then not offered. */
  readonly supported = this.backend !== null;

  private live: SaveSphereReadCache | null = null;

  constructor() {
    effect(() => {
      const enabled = this.enabled();
      // Off, now or at start-up: wipe. The start-up wipe retries a delete that failed last time and skips a database that is not there.
      if (!enabled) untracked(() => void this.wipe());
    });
  }

  cache(): SaveSphereReadCache | null {
    if (!this.enabled() || this.backend === null) return null;
    return (this.live ??= new SaveSphereReadCache(this.backend));
  }

  setOffline(offline: boolean): void {
    if (this.offline() !== offline) this.offline.set(offline);
  }

  async wipe(): Promise<void> {
    this.live?.dispose();
    this.live = null;
    this.offline.set(false);
    try {
      await this.backend?.destroy();
    } catch {
      // never throws: a wipe that could not finish is retried the next time the cache is switched off or this app starts
    }
  }

  /** "Clear cached copy now": empties the cache, keeps the setting. The next online read fills it again. */
  async clearNow(): Promise<void> {
    this.offline.set(false);
    const cache = this.cache();
    try {
      await cache?.clear();
    } catch {
      await this.wipe();
    }
  }
}
