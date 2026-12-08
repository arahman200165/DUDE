import type { CaptureQueueEntry } from './savesphere-capture-queue';

/**
 * The pure model of the capture queue's two prompts (32-SS3, Milestone 900 part B; PD-187, PD-053 amended): the sign-out warning ("N captures haven't uploaded yet": Export as a file, Cancel, Sign out and
 * delete) and the different-owner prompt (the queue in this browser belongs to another account: Export as a file, Discard, Decide later). No signal, no storage, no network: the guard service
 * (`savesphere-capture-sign-out.service.ts`) holds the state and the dialog only draws it. Every sentence is fixed text built from a count: nothing a capture said ever reaches a prompt.
 *
 * Destructive-Action Contract (docs/architecture/SECURITY_ARCHITECTURE.md): deleting the queue is a mutation of the user's own data, so it is two steps. Step one is the PREVIEW: opening the prompt changes
 * nothing and says how many captures (and in which state) would be lost. Step two is the explicit CONFIRM: it only counts after the owner ticked the consent line and only through its own button, which
 * never has the focus when the prompt opens. Exporting and cancelling never delete anything. `CAPTURE_QUEUE_DISCARD_CONSEQUENCE_CLASS` records the class: the flow deletes stored user data
 * (the same `database-write` class the SaveSphere purge and vault destroy flows carry); it is a core flow, not a tool, so no manifest declares it and its boundary spec runs in the high-consequence gate.
 */
export const CAPTURE_QUEUE_DISCARD_ACTION = 'savesphere.capture-queue-discard';
export const CAPTURE_QUEUE_DISCARD_CONSEQUENCE_CLASS = ['database-write'] as const;

export type CaptureQueuePromptKind = 'sign-out' | 'other-owner';

export interface CaptureQueueSummary {
  /** Everything that has not reached the Hub. */
  readonly count: number;
  /** Not `failed`: still going to upload. */
  readonly waiting: number;
  readonly failed: number;
}

export function summarizeCaptureQueue(entries: readonly Pick<CaptureQueueEntry, 'state'>[]): CaptureQueueSummary {
  const failed = entries.filter((entry) => entry.state === 'failed').length;
  return { count: entries.length, waiting: entries.length - failed, failed };
}

const noun = (count: number): string => (count === 1 ? 'capture' : 'captures');

/** "3 captures haven't uploaded yet" / "1 capture hasn't uploaded yet". */
export function describeUnsent(summary: CaptureQueueSummary): string {
  return `${summary.count} ${noun(summary.count)} ${summary.count === 1 ? "hasn't" : "haven't"} uploaded yet`;
}

/** "2 waiting to upload, 1 failed" (zero parts are left out). */
export function describeUnsentStates(summary: CaptureQueueSummary): string {
  const parts: string[] = [];
  if (summary.waiting > 0) parts.push(`${summary.waiting} waiting to upload`);
  if (summary.failed > 0) parts.push(`${summary.failed} failed`);
  return parts.join(', ');
}

/** The consent line the owner ticks before the delete button works. */
export function describeDiscardConsent(summary: CaptureQueueSummary, kind: CaptureQueuePromptKind): string {
  const what = `${summary.count} ${noun(summary.count)} (and any files with ${summary.count === 1 ? 'it' : 'them'})`;
  return kind === 'sign-out'
    ? `I understand that ${what} will be deleted from this browser when I sign out, and cannot be recovered.`
    : `I understand that ${what} from the other account will be deleted from this browser, and cannot be recovered.`;
}

export const CAPTURE_EXPORT_UNENCRYPTED_WARNING =
  'The exported file is not encrypted: anyone who can open it can read these captures and their files. Keep it somewhere safe and delete it once the captures are saved elsewhere.';

export const CAPTURE_EXPORT_FAILED_MESSAGE = 'The file could not be made, so nothing was exported and nothing was deleted.';

/** What the sign-in page says while captures wait in this browser (a 401, or the owner never came back). */
export function describeSignInNotice(count: number): string {
  return `Sign in to upload ${count} ${noun(count)} waiting in this browser.`;
}

/** The second line of the sign-in notice: what keeps them and for how long (the queue drops entries after 30 days). */
export const CAPTURE_SIGN_IN_NOTICE_DETAIL = 'They are kept encrypted in this browser for up to 30 days and upload when the same account signs in.';

export function describePromptTitle(kind: CaptureQueuePromptKind, summary: CaptureQueueSummary): string {
  return kind === 'sign-out' ? `${describeUnsent(summary)}` : `${summary.count} ${noun(summary.count)} from another account ${summary.count === 1 ? 'is' : 'are'} waiting in this browser`;
}

export function describePromptBody(kind: CaptureQueuePromptKind): string {
  return kind === 'sign-out'
    ? 'Signing out deletes them from this browser. Export them as a file first if you want to keep them, or cancel and stay signed in so they can upload.'
    : 'They were saved while another account was signed in here, so they are never uploaded as this account. Export them as a file to keep them, or discard them. Nothing uploads until you choose.';
}

// ---- The prompt's state machine ----------------------------------------------------------------------------------------------------------------

export type CaptureQueuePromptState =
  | { readonly type: 'closed' }
  | {
      readonly type: 'warning';
      readonly kind: CaptureQueuePromptKind;
      readonly summary: CaptureQueueSummary;
      /** The consent line is ticked. */
      readonly consent: boolean;
      readonly exporting: boolean;
      readonly exported: boolean;
      readonly error: string | null;
    };

export type CaptureQueuePromptEvent =
  | { readonly type: 'open'; readonly kind: CaptureQueuePromptKind; readonly summary: CaptureQueueSummary }
  | { readonly type: 'consent'; readonly value: boolean }
  | { readonly type: 'export-start' }
  | { readonly type: 'export-done' }
  | { readonly type: 'export-failed' }
  | { readonly type: 'cancel' }
  | { readonly type: 'confirm' };

/** What a transition asks the caller to do: nothing, leave everything as it is (`cancel`), or delete the queue (`discard`, only from `confirm`). */
export type CaptureQueuePromptOutcome = 'none' | 'cancel' | 'discard';

export const CLOSED_CAPTURE_QUEUE_PROMPT: CaptureQueuePromptState = { type: 'closed' };

/**
 * The confirmation boundary. `discard` is produced ONLY by `confirm` from an open prompt whose consent line is ticked and that is not exporting; opening, ticking, exporting and cancelling never
 * produce it. Closing the prompt by any route other than `confirm` is `cancel`.
 */
export function reduceCaptureQueuePrompt(state: CaptureQueuePromptState, event: CaptureQueuePromptEvent): { readonly state: CaptureQueuePromptState; readonly outcome: CaptureQueuePromptOutcome } {
  if (event.type === 'open') {
    // An empty queue has nothing to warn about, and a prompt already open is never replaced (one decision at a time).
    if (state.type !== 'closed' || event.summary.count === 0) return { state, outcome: 'none' };
    return { state: { type: 'warning', kind: event.kind, summary: event.summary, consent: false, exporting: false, exported: false, error: null }, outcome: 'none' };
  }
  if (state.type !== 'warning') return { state, outcome: 'none' };
  switch (event.type) {
    case 'consent':
      return { state: { ...state, consent: event.value }, outcome: 'none' };
    case 'export-start':
      return state.exporting ? { state, outcome: 'none' } : { state: { ...state, exporting: true, error: null }, outcome: 'none' };
    case 'export-done':
      return { state: { ...state, exporting: false, exported: true, error: null }, outcome: 'none' };
    case 'export-failed':
      return { state: { ...state, exporting: false, error: CAPTURE_EXPORT_FAILED_MESSAGE }, outcome: 'none' };
    case 'cancel':
      return { state: CLOSED_CAPTURE_QUEUE_PROMPT, outcome: 'cancel' };
    case 'confirm':
      if (!state.consent || state.exporting) return { state, outcome: 'none' };
      return { state: CLOSED_CAPTURE_QUEUE_PROMPT, outcome: 'discard' };
  }
}
