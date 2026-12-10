import { Injectable, inject } from '@angular/core';
import type { DesktopSaveSphereBridge } from '@dude-devtools/contracts/shared/models/platform-bridge.model';
import { PLATFORM_BRIDGE } from '../platform/platform-bridge.adapter';

/**
 * What a wipe request came to: `wiped` the local copy was deleted, `none` there is no replica here (Pages, Hub web, a desktop without one), `kept` the Agent refused
 * because edits have not reached the Hub yet (`pending-changes`; they are never discarded silently), `failed` the call or the delete failed.
 */
export type ReplicaWipeOutcome = 'wiped' | 'none' | 'kept' | 'failed';

/**
 * Asks the Device Agent to delete this device's SaveSphere copy (database, documents, attachments). Never throws and never blocks the flow that called it (Clear data,
 * leaving a Hub, reconnecting to a different Hub): a failure leaves the copy in place and Settings says so. `discardPending` drops edits the Hub has not received;
 * leave it off unless the owner already agreed to lose them or the Hub they were written for is gone.
 */
export async function wipeSaveSphereReplica(bridge: () => DesktopSaveSphereBridge | undefined, options: { readonly discardPending?: boolean } = {}): Promise<ReplicaWipeOutcome> {
  const replica = bridge();
  if (replica === undefined) return 'none';
  try {
    const result = await replica.wipe(options.discardPending === true ? { discardPending: true } : {});
    if (result.ok) return 'wiped';
    return result.error.code === 'pending-changes' ? 'kept' : 'failed';
  } catch {
    return 'failed';
  }
}

/** The same call as an injectable, for the services that already live in the injection context. */
@Injectable({ providedIn: 'root' })
export class SaveSphereReplicaWipe {
  private readonly bridge = inject(PLATFORM_BRIDGE);

  wipe(options: { readonly discardPending?: boolean } = {}): Promise<ReplicaWipeOutcome> {
    return wipeSaveSphereReplica(() => this.bridge.get()?.savesphere, options);
  }
}
