/**
 * PD-164: one closed save-state vocabulary for the editor and every list. A replica client (desktop, Android) goes
 * `locally saved` then `pending upload` then `saved to Hub`; the web client has no local durable write, so it omits
 * `locally saved` and goes straight from an edit to `pending upload`. `failed` is entered when a local write or an upload
 * fails and is left only by `retry`. The reducer is pure: the caller owns the transport and feeds back what happened.
 */
export const SAVE_STATES = ['locally-saved', 'pending-upload', 'saved-to-hub', 'failed'] as const;
export type SaveState = (typeof SAVE_STATES)[number];

/** `replica` clients write locally first; `web` clients write only to the Hub. */
export type SaveMode = 'replica' | 'web';

export const SAVE_STATE_LABELS: Record<SaveState, string> = {
  'locally-saved': 'locally saved',
  'pending-upload': 'pending upload',
  'saved-to-hub': 'saved to Hub',
  failed: 'failed',
};

export interface SaveStatus {
  state: SaveState;
  /** Edits committed locally (replica) or queued (web) that the Hub has not acknowledged yet. */
  outstanding: number;
}

export type SaveEvent =
  /** An edit became durable: written to the local replica, or queued for upload on web. */
  | { type: 'edit-committed' }
  /** An upload attempt started. */
  | { type: 'upload-started' }
  /** The Hub acknowledged an upload that covered `covered` outstanding edits. */
  | { type: 'upload-acked'; covered: number }
  | { type: 'upload-failed' }
  | { type: 'local-write-failed' }
  | { type: 'retry' };

/** A freshly opened item with nothing outstanding. */
export const INITIAL_SAVE_STATUS: SaveStatus = { state: 'saved-to-hub', outstanding: 0 };

export function reduceSaveState(status: SaveStatus, event: SaveEvent, mode: SaveMode): SaveStatus {
  const queued: SaveState = mode === 'replica' ? 'locally-saved' : 'pending-upload';
  switch (event.type) {
    case 'edit-committed':
      // A failed state stays failed until the owner retries; the edit is still counted and will be sent.
      return { state: status.state === 'failed' ? 'failed' : queued, outstanding: status.outstanding + 1 };
    case 'upload-started':
      return status.outstanding > 0 && status.state !== 'failed' ? { ...status, state: 'pending-upload' } : status;
    case 'upload-acked': {
      const outstanding = Math.max(0, status.outstanding - Math.max(0, event.covered));
      if (status.state === 'failed') return { state: 'failed', outstanding };
      return { state: outstanding === 0 ? 'saved-to-hub' : queued, outstanding };
    }
    case 'upload-failed':
    case 'local-write-failed':
      return { ...status, state: 'failed' };
    case 'retry':
      if (status.state !== 'failed') return status;
      return { state: status.outstanding === 0 ? 'saved-to-hub' : 'pending-upload', outstanding: status.outstanding };
  }
}

export function saveStateLabel(state: SaveState): string {
  return SAVE_STATE_LABELS[state];
}

/** True when nothing is waiting and nothing failed. */
export function isSettled(status: SaveStatus): boolean {
  return status.state === 'saved-to-hub' && status.outstanding === 0;
}
