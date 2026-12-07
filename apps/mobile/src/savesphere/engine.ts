import type { MobileReplica } from './replica';

/**
 * The seam between the Android sync driver and the SaveSphere replica (32-SS2, Milestone 880, PD-171, PD-174). `MobileSyncDriver` knows only this interface: it
 * calls `isConsented()` before every round and, when true, `sync()` on the SAME cadence as the workbench categories (foreground, a `changes-available` nudge, the
 * retry timer; never in the background, PD-096). The Hub calls (enable, preview, confirm, feed, operations, documents, blobs) live behind it (chunk A2), so the
 * driver gains no SaveSphere knowledge and the workbench categories keep their own consent flow.
 */
export interface ReplicaSyncRun {
  /** Throws when the driver was suspended (the app left the foreground, the context changed): the engine must stop between phases and let the error propagate. */
  assertActive(): void;
}

export interface ReplicaCategoryEngine {
  /** The replica to read for UI state; the engine is its only writer on the sync side. */
  readonly replica: MobileReplica;
  /**
   * The owner's `savesphere` category switch alone (not yet enabled or confirmed). The driver reports it to the Hub in every state report, because the Hub gates ALL replica
   * routes, `enable` included, on the device's own last report of it (403 `category-disabled` otherwise).
   */
  isCategoryOn(): Promise<boolean>;
  /** The `savesphere` category consent: the owner enabled it on this device AND confirmed the first-sync preview and budget (never true before). */
  isConsented(): Promise<boolean>;
  /**
   * One sync pass: push unsent operations and document updates, pull the feed, documents and blobs, within the budget. Sync failures are recorded in the replica
   * (`recordSyncResult`) and RESOLVE; only a `MobileHubError` (authority, pin, revocation: the driver turns it into its own blocked state), a driver suspension or an
   * unexpected defect is thrown.
   */
  sync(run: ReplicaSyncRun): Promise<void>;
}
