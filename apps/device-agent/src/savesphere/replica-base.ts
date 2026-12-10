import type { SaveSphereItemMeta } from '@dude-devtools/contracts/hub';
import type { ReplicaInboxReason } from './replica-types.js';

/**
 * `items.base_json`: the Hub-confirmed state an optimistic local edit was made on. The metadata part is exactly the `base` an `item.update` carries (so the Hub's
 * three-way merge can keep a removed tag or collection); the `inbox` part (Milestone 898) is local only, so a refused edit can put the inbox back. It is stripped
 * before anything goes on the wire. A `base_json` written before version 2 has no `inbox`; reading one means "unknown", and a revert leaves the inbox as it is.
 */
export interface InboxBase {
  inboxAt: string | null;
  inboxReason: ReplicaInboxReason | null;
  snoozedUntil: string | null;
}

export const encodeBase = (meta: SaveSphereItemMeta, inbox: InboxBase): string => JSON.stringify({ ...meta, inbox });

export function decodeBase(json: string): { meta: SaveSphereItemMeta; inbox: InboxBase | undefined } {
  const { inbox, ...meta } = JSON.parse(json) as SaveSphereItemMeta & { inbox?: InboxBase };
  return { meta, inbox };
}
