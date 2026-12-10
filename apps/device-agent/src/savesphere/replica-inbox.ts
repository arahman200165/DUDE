import type { SaveSphereItemPatch } from '@dude-devtools/contracts/hub';
import { enterInbox, isInboxReason, leaveInbox } from '@dude-devtools/savesphere';
import type { InboxState } from '@dude-devtools/savesphere';
import { ReplicaError } from './replica-types.js';

/**
 * The inbox half of an optimistic edit (PD-183, Milestone 898). It mirrors the Hub's rule (`planInbox` in the Hub's items service) so the local row says what the Hub will
 * say once the operation lands: last-writer-wins by the edit's time against the stored `inbox_at` (an edit made before the item re-entered the inbox does not touch it; an
 * entry applies only if newer than the current one), and an edit that adds a tag or a collection, or archives, leaves the inbox without naming it. A trashed item is skipped.
 */

const invalid = (message: string): ReplicaError => new ReplicaError('invalid', message);

/** A client instant as canonical ISO-8601 UTC text (so inbox instants compare as strings). */
export function canonicalInstant(value: unknown, what: string): string {
  const ms = typeof value === 'string' && value.length <= 40 ? Date.parse(value) : Number.NaN;
  if (Number.isNaN(ms)) throw invalid(`${what} is not a valid date.`);
  return new Date(ms).toISOString();
}

export const hasInboxFields = (patch: Pick<SaveSphereItemPatch, 'inboxAt' | 'inboxReason' | 'snoozedUntil'>): boolean =>
  patch.inboxAt !== undefined || patch.inboxReason !== undefined || patch.snoozedUntil !== undefined;

/** The shape rules of the three inbox fields; the patch is returned with its instants canonicalized. */
export function checkInboxPatch(patch: SaveSphereItemPatch): Pick<SaveSphereItemPatch, 'inboxAt' | 'inboxReason' | 'snoozedUntil'> {
  const { inboxAt, inboxReason, snoozedUntil } = patch;
  const out: Pick<SaveSphereItemPatch, 'inboxAt' | 'inboxReason' | 'snoozedUntil'> = {};
  if (inboxReason !== undefined && inboxReason !== null && !isInboxReason(inboxReason)) throw invalid('Unknown inbox reason.');
  if (typeof inboxAt === 'string') {
    out.inboxAt = canonicalInstant(inboxAt, 'inboxAt');
    if (inboxReason === undefined || inboxReason === null) throw invalid('Entering the inbox needs a reason.');
    out.inboxReason = inboxReason;
  } else if (inboxAt === null) {
    if ((inboxReason ?? null) !== null || (snoozedUntil ?? null) !== null) throw invalid('Leaving the inbox carries no reason or snooze.');
    out.inboxAt = null;
  } else if (inboxAt === undefined) {
    if ((inboxReason ?? null) !== null) throw invalid('An inbox reason needs inboxAt.');
  } else {
    throw invalid('inboxAt must be a date or null.');
  }
  if (typeof snoozedUntil === 'string') out.snoozedUntil = canonicalInstant(snoozedUntil, 'snoozedUntil');
  else if (snoozedUntil === null) out.snoozedUntil = null;
  else if (snoozedUntil !== undefined) throw invalid('snoozedUntil must be a date or null.');
  return out;
}

/** The inbox state an edit made at `editedAt` leaves, or undefined for no change. */
export function planInbox(
  current: InboxState,
  patch: Pick<SaveSphereItemPatch, 'inboxAt' | 'inboxReason' | 'snoozedUntil'>,
  implicitLeave: boolean,
  editedAt: string,
): InboxState | undefined {
  const reEntered = current.inboxAt !== null && current.inboxAt > editedAt;
  let next = current;
  let entered = false;
  if (implicitLeave && current.inboxAt !== null && !reEntered) next = leaveInbox(next);
  if (patch.inboxAt === null) {
    if (next.inboxAt !== null && !reEntered) next = leaveInbox(next);
  } else if (typeof patch.inboxAt === 'string') {
    if (next.inboxAt === null || patch.inboxAt > next.inboxAt) {
      next = enterInbox(next, patch.inboxReason as NonNullable<InboxState['inboxReason']>, patch.inboxAt);
      entered = true;
    }
  }
  if (patch.snoozedUntil !== undefined && next.inboxAt !== null && (entered || !reEntered)) next = { ...next, snoozedUntil: patch.snoozedUntil };
  return next.inboxAt === current.inboxAt && next.inboxReason === current.inboxReason && next.snoozedUntil === current.snoozedUntil ? undefined : next;
}
