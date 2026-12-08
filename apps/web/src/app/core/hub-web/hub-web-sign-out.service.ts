import { Injectable, inject } from '@angular/core';
import { wipeHubWebOrigin, type WipeIdb } from '@dude/persistence';
import { hardNavigate } from '../hub/hub-app-entry';
import { HISTORY_DB_NAME } from '../history/history-repository';
import { NETWORK_HISTORY_DB_NAME } from '../platform/network-run-repository';
import { SAVESPHERE_CACHE_DB_NAME } from '../savesphere/savesphere-cache-idb';
import { SAVESPHERE_CAPTURE_DB_NAME } from '../savesphere/savesphere-capture-queue-store';
import { SaveSphereCacheService } from '../savesphere/savesphere-cache.service';
import { HubSignOutCancelled, SaveSphereCaptureGuard } from '../savesphere/savesphere-capture-sign-out.service';
import { SaveSphereVaultStore } from '../savesphere/savesphere-vault.store';
import { HubWebConnectionService } from './hub-web-connection.service';
import { HubWebSyncInfo } from './hub-web-sync-info';

export { HubSignOutCancelled };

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

/** The same IndexedDB handle without one database (the capture queue, when it must outlive the wipe). */
export function withoutDatabase(idb: WipeIdb | undefined, name: string): WipeIdb | undefined {
  if (idb === undefined) return undefined;
  return {
    databases: idb.databases === undefined ? undefined : async () => (await idb.databases!()).filter((db) => db.name !== name),
    deleteDatabase: (target) => (target === name ? Promise.resolve() : idb.deleteDatabase(target)),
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
  private readonly captures = inject(SaveSphereCaptureGuard);

  /**
   * Warns about unsent captures FIRST (PD-187: nothing is deleted or signed out before the owner has seen "N captures haven't uploaded yet" and chosen), then sends the sign-out request with the
   * session-expiry redirect held back; a failed request releases it. Cancelling the warning throws `HubSignOutCancelled` before anything changed: callers leave the session as it is.
   */
  async request<T>(signOut: () => Promise<T>): Promise<T> {
    if (!(await this.captures.confirmSignOut())) throw new HubSignOutCancelled();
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
    // The capture queue goes only after the owner confirmed deleting it (the warning ran in `request`); with unsent captures and no confirmation the origin wipe leaves its database alone.
    const { keepQueue } = await this.captures.prepareWipe();
    const idb = typeof indexedDB === 'undefined' ? undefined : browserIdb(indexedDB);
    await wipeHubWebOrigin({
      local: localStorage,
      session: sessionStorage,
      idb: keepQueue ? withoutDatabase(idb, SAVESPHERE_CAPTURE_DB_NAME) : idb,
      knownDatabases: keepQueue ? KNOWN_INDEXED_DB_NAMES.filter((name) => name !== SAVESPHERE_CAPTURE_DB_NAME) : KNOWN_INDEXED_DB_NAMES,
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
