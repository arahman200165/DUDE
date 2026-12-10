import type { SaveSphereDocErrorCode } from '@dude-devtools/contracts/hub';
import { SAVESPHERE_ERROR_MESSAGES } from './savesphere-errors';
import { SaveSphereError } from './savesphere.port';
import type { SaveSphereDocTerminalReason } from './savesphere-doc-transport';

/**
 * What stops or limits the editor right now, as a `SaveSphereError` with a fixed sentence (nothing the Hub or the note said reaches a live region). `reason`
 * carries the Hub's own `doc-error` code. `blocking` means the local copy holds a change the Hub refused, so the editor stays read-only until the owner
 * discards the unsaved change and reloads the note.
 */
export interface SaveSphereDocIssue {
  readonly error: SaveSphereError;
  readonly blocking: boolean;
}

const issue = (kind: ConstructorParameters<typeof SaveSphereError>[0], message: string, reason?: string, blocking = false): SaveSphereDocIssue => ({
  error: new SaveSphereError(kind, message, reason),
  blocking,
});

/** The Hub link is down and is being retried: the editor is read-only until it is back (Hub web writes are online-only, PD-053). */
export const HUB_UNREACHABLE_ISSUE: SaveSphereDocIssue = issue(
  'unreachable',
  'Hub unreachable. The note is read-only until the connection is back; reconnecting automatically. Anything the Hub has not confirmed shows as failed and is sent again on reconnect.',
);

/** The local limit check refused an update before it was sent (a single transaction over the 256 KiB frame ceiling, PD-161). */
export const LOCAL_UPDATE_TOO_LARGE_ISSUE: SaveSphereDocIssue = issue(
  'too-large',
  'That change is larger than the Hub accepts in one step (256 KiB), so it was not saved. Discard it to carry on editing; split a very large paste into smaller pieces.',
  'update-too-large',
  true,
);

/** A `doc-error` the Hub sent for a frame or for the open itself. */
export function issueForDocError(code: SaveSphereDocErrorCode): SaveSphereDocIssue {
  switch (code) {
    case 'update-too-large':
      return LOCAL_UPDATE_TOO_LARGE_ISSUE;
    case 'doc-too-large':
      return issue('too-large', 'This change would make the note larger than a note may be (4 MiB), so it was not saved. Discard it to carry on editing; the saved note is unchanged.', code, true);
    case 'invalid-update':
      return issue('rejected', 'The Hub could not read that change, so it was not saved. Discard it to carry on editing.', code, true);
    case 'not-found':
      return issue('not-found', 'This note no longer exists on the Hub.', code);
    case 'unsupported-type':
      return issue('rejected', 'This item has no editable body.', code);
    case 'limit':
      return issue('rejected', 'Too many notes are open at once. Close another note, then retry.', code);
    case 'unavailable':
      return issue('unreachable', 'Notes are not available on the Hub right now. Retry in a moment.', code);
  }
}

/** A link that stopped for good. */
export function issueForTerminal(reason: SaveSphereDocTerminalReason): SaveSphereDocIssue {
  switch (reason) {
    case 'session-expired':
      return issue('unauthorized', SAVESPHERE_ERROR_MESSAGES.unauthorized);
    case 'transferred':
      return issue('transferred', SAVESPHERE_ERROR_MESSAGES.transferred);
    case 'incompatible':
      return issue('incompatible', SAVESPHERE_ERROR_MESSAGES.incompatible);
    case 'unavailable':
      return issue('unavailable', SAVESPHERE_ERROR_MESSAGES.unavailable);
  }
}

const KNOWN_CODES: readonly string[] = ['not-found', 'unsupported-type', 'update-too-large', 'doc-too-large', 'invalid-update', 'limit', 'unavailable'];

/** A code from a newer Hub reads as `unavailable`: refused either way. */
export const toDocErrorCode = (code: string): SaveSphereDocErrorCode => (KNOWN_CODES.includes(code) ? (code as SaveSphereDocErrorCode) : 'unavailable');
