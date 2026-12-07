import { isIP } from 'node:net';
import type { BlockReason, BlockedEvent } from '../../net/safe-fetch/index.js';
import { SYSTEM_ACTOR, auditEvent, commit } from '../context.js';
import type { SaveSphereContext } from '../context.js';

/** The refusals of the SSRF guard: no retry, and audited as `savesphere.fetch-blocked` (shared by the metadata job and the readable-text job). */
export const GUARD_REASONS: ReadonlySet<BlockReason> = new Set(['scheme', 'port', 'userinfo', 'host-name', 'address', 'bad-url', 'bad-redirect', 'too-many-redirects']);

/**
 * Audits a guard refusal: reason, hop and host NAME (PD-190, PD-199). A literal IP host is only flagged, and a URL is never recorded. Only guard refusals are audited (not DNS, timeout or network
 * failures), and auditing never changes the outcome of the fetch.
 */
export function auditFetchBlocked(ctx: SaveSphereContext, itemId: string, event: BlockedEvent): void {
  if (!GUARD_REASONS.has(event.reason)) return;
  try {
    commit(ctx, () => auditEvent(ctx, {
      event: 'savesphere.fetch-blocked', outcome: 'denied', actor: SYSTEM_ACTOR, at: ctx.now(), dedupeKey: `fetch.blocked:${ctx.newId()}`,
      detail: { itemId, reason: event.reason, hop: event.hop, ...(isIP(event.host) === 0 && event.host.length > 0 ? { host: event.host.slice(0, 253) } : { literal: true }) },
    }));
  } catch { /* auditing a refusal never changes the outcome */ }
}
