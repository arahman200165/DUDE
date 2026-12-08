import { Injectable, inject } from '@angular/core';
import { wipeHubWebOrigin, type WipeIdb } from '@dude/persistence';
import { hardNavigate } from '../hub/hub-app-entry';
import { HISTORY_DB_NAME } from '../history/history-repository';
import { NETWORK_HISTORY_DB_NAME } from '../platform/network-run-repository';
import { SAVESPHERE_CACHE_DB_NAME } from '../savesphere/savesphere-cache-idb';
import { SAVESPHERE_CAPTURE_DB_NAME } from '../savesphere/savesphere-capture-queue-store';
import { SaveSphereCacheService } from '../savesphere/savesphere-cache.service';
import { SaveSphereVaultStore } from '../savesphere/savesphere-vault.store';
import { HubWebConnectionService } from './hub-web-connection.service';
import { HubWebSyncInfo } from './hub-web-sync-info';

/** Every IndexedDB database the web app creates by name (history, network history, the opt-in SaveSphere read cache of PD-172 and the SaveSphere capture queue of PD-187). */
export const KNOWN_INDEXED_DB_NAMES: readonly string[] = [HISTORY_DB_NAME, NETWORK_HISTORY_DB_NAME, SAVESPHERE_CACHE_DB_NAME, SAVESPHERE_CAPTURE_DB_NAME];

/** `indexedDB.deleteDatabase` as a promise; `blocked` resolves too (the delete completes once the page's connections close). */
function browserIdb(factory: IDBFactory): WipeIdb {
  return {
    databases: typeof factory.databases === 'function' ? () => factory.databases() : undefined,
    deleteDatabase: (name) =>
      new Promise<void>((resolve, reject) => {
        const request = factory.deleteDatabase(name);
        request.onsuccess = () => resolve();
        request.onblocked = () => resolve();
        request.onerror = () => reject(request.error);
      }),
  };
}

/**
 * Hub web sign-out, after the Hub accepted it (PD-053): stop the realtime link and the kv timers, lock writes, wipe
 * this origin's browser storage (installation id included) and load the sign-in page fresh. Session expiry never comes
 * through here: it only navigates to sign-in and keeps local data.
 */
@Injectable({ providedIn: 'root' })
export class HubWebSignOut {
  private readonly info = inject(HubWebSyncInfo);
  private readonly connection = inject(HubWebConnectionService);
  private readonly saveSphereCache = inject(SaveSphereCacheService);
  private readonly vault = inject(SaveSphereVaultStore);

  /** Sends the sign-out request with the session-expiry redirect held back; a failed request releases it. */
  async request<T>(signOut: () => Promise<T>): Promise<T> {
    this.info.signingOut = true;
    try {
      // The vault locks on the Hub and is cleared from this page before the session ends (it waits only briefly and never throws).
      await this.vault.lockForSignOut();
      return await signOut();
    } catch (error) {
      this.info.signingOut = false;
      throw error;
    }
  }

  async completeSignOut(): Promise<void> {
    this.info.stopAll();
    this.connection.set('session-expired');
    this.vault.clear();
    // First the live SaveSphere read cache (PD-172): it stops accepting write-behind, then its database goes (the origin wipe below would delete it anyway).
    await this.saveSphereCache.wipe();
    await wipeHubWebOrigin({
      local: localStorage,
      session: sessionStorage,
      idb: typeof indexedDB === 'undefined' ? undefined : browserIdb(indexedDB),
      knownDatabases: KNOWN_INDEXED_DB_NAMES,
    });
    // Anything that wrote between the wipe and the unload (an appearance effect, a flushing signal) goes too.
    window.addEventListener('pagehide', () => {
      try {
        localStorage.clear();
        sessionStorage.clear();
      } catch {
        // storage unavailable
      }
    }, { once: true });
    await hardNavigate('/hub/sign-in');
  }
}
