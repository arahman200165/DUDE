import type { SaveSphereReplicaEvent } from './savesphere.port';

/**
 * What a burst of replica events asks the store to reload (Milestone 878, chunk B2). Events arrive per write and per sync step, so the store collects them for a short
 * pause (`LIVE_REFRESH_DELAY_MS`, with a ceiling so a long editing session still refreshes) and asks `planRefresh` once. Pure: the store runs the plan under its own
 * stale-answer counters.
 */

/** The pause after the last event before reloading, and the longest an unbroken burst may wait. */
export const LIVE_REFRESH_DELAY_MS = 300;
export const LIVE_REFRESH_MAX_WAIT_MS = 1500;

export interface RefreshPlan {
  /** The item list, Needs review and the facets (notebooks and tags with counts). */
  readonly lists: boolean;
  /** Re-read the open item from the replica (never for this window's own edits, which the store already holds). */
  readonly openItem: boolean;
  /** Re-read the open item's links and backlinks (the Hub changed something). */
  readonly relations: boolean;
  /** Re-read the open item's attachments (bytes arrived or were evicted, or the item changed). */
  readonly attachments: boolean;
  /** Re-run the active search against the replica (a sync changed rows). */
  readonly search: boolean;
  /** Reload the changes the Hub refused. */
  readonly failedOps: boolean;
  /** Re-read the open item's chip input. */
  readonly saveState: boolean;
}

const NONE: RefreshPlan = { lists: false, openItem: false, relations: false, attachments: false, search: false, failedOps: false, saveState: false };

export function planRefresh(events: readonly SaveSphereReplicaEvent[], openItemId: string | null): RefreshPlan {
  const plan = { ...NONE };
  for (const event of events) {
    if (event.kind === 'status') {
      plan.saveState = true;
      plan.failedOps = true;
      continue;
    }
    const change = event.change;
    const touchesOpen = openItemId !== null && (change.itemsTruncated || change.items.includes(openItemId) || change.docs.includes(openItemId));
    const touchesAnyItem = change.items.length > 0 || change.itemsTruncated;
    if (touchesAnyItem) plan.lists = true;
    if (change.source === 'sync') {
      if (touchesAnyItem) plan.search = true;
      if (touchesOpen) {
        plan.openItem = true;
        plan.relations = true;
        plan.attachments = true;
      }
    }
    if (change.blobs && openItemId !== null) plan.attachments = true;
    if (change.outbox) plan.failedOps = true;
    if (change.state || change.outbox || touchesOpen) plan.saveState = true;
  }
  return plan;
}
