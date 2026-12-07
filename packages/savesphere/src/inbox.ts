import type { InboxReason } from './capture.js';

/**
 * The inbox fields of an item and the pure rules that move them (32-SS3, Milestone 894, PD-183, PD-185). `inboxAt` set means untriaged; `inboxReason` is only ever set with it;
 * `snoozedUntil` hides an item from the inbox LIST until that instant (the list applies it, no job clears it). All three are last-writer-wins metadata fields.
 */
export interface InboxState {
  inboxAt: string | null;
  inboxReason: InboxReason | null;
  snoozedUntil: string | null;
}

export const NOT_IN_INBOX: InboxState = { inboxAt: null, inboxReason: null, snoozedUntil: null };

/**
 * The actions that leave the inbox (PD-183): filing into a notebook or collection, adding a tag, archiving, trashing, and pressing Done. Bulk forms exist for every one.
 */
export const INBOX_TRIAGE_ACTIONS = ['file', 'tag', 'archive', 'trash', 'done'] as const;
export type InboxTriageAction = (typeof INBOX_TRIAGE_ACTIONS)[number];

export function isInboxTriageAction(value: unknown): value is InboxTriageAction {
  return typeof value === 'string' && (INBOX_TRIAGE_ACTIONS as readonly string[]).includes(value);
}

/**
 * An item (new, or one a later capture matched) enters or re-enters the inbox at `at` for `reason`. Any snooze ends: whatever the owner postponed has come back.
 */
export function enterInbox(state: InboxState, reason: InboxReason, at: string): InboxState {
  void state;
  return { inboxAt: at, inboxReason: reason, snoozedUntil: null };
}

/** A triage action leaves the inbox. The snooze goes with it (an item that is not untriaged has nothing to hide). */
export function leaveInbox(state: InboxState): InboxState {
  void state;
  return NOT_IN_INBOX;
}

/** Snooze hides an untriaged item until `until`; an item that is not in the inbox has nothing to snooze and is returned unchanged. */
export function snoozeInbox(state: InboxState, until: string): InboxState {
  return state.inboxAt === null ? state : { ...state, snoozedUntil: until };
}

/** Whether the inbox list shows the item at `now` (ISO-8601 UTC strings compare chronologically): untriaged and not snoozed past `now`. */
export function isShownInInbox(state: InboxState, now: string): boolean {
  return state.inboxAt !== null && (state.snoozedUntil === null || state.snoozedUntil <= now);
}

/** Whether the item carries the duplicate badge of PD-185. */
export const hasDuplicateBadge = (state: InboxState): boolean => state.inboxAt !== null && state.inboxReason === 'duplicate';
