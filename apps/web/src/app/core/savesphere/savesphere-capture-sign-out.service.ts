import { Injectable, InjectionToken, effect, inject, signal, untracked } from '@angular/core';
import { downloadFile } from '../../shared/utils/download-file';
import { buildCaptureExport } from './savesphere-capture-export';
import { CAPTURE_QUEUE_CONTROL } from './savesphere-capture-queue';
import {
  CLOSED_CAPTURE_QUEUE_PROMPT, reduceCaptureQueuePrompt, summarizeCaptureQueue, type CaptureQueuePromptEvent, type CaptureQueuePromptKind, type CaptureQueuePromptState,
} from './savesphere-capture-sign-out';

/** Saves the exported file (a browser download by default; a spec replaces it). */
export const CAPTURE_EXPORT_SAVER = new InjectionToken<(bytes: Uint8Array, fileName: string) => void>('CAPTURE_EXPORT_SAVER', {
  providedIn: 'root',
  factory: () => (bytes, fileName) => downloadFile(bytes, fileName, 'application/zip'),
});

/** Thrown by `HubWebSignOut.request` when the owner cancelled the sign-out warning: nothing was changed and the session is intact. */
export class HubSignOutCancelled extends Error {
  constructor() {
    super('Sign-out cancelled.');
    this.name = 'HubSignOutCancelled';
  }
}

/**
 * The capture queue's two prompts (32-SS3, Milestone 900 part B; PD-187): the Hub web sign-out warning and the different-owner prompt. The state machine is `reduceCaptureQueuePrompt`
 * (pure, the confirmation boundary); this service holds its state for the dialog (`app-hub-web-overlay` draws it), runs the export and, for a sign-out, carries the decision to `completeSignOut`.
 *
 * - `confirmSignOut()` runs BEFORE the sign-out request. An empty queue (or a build with no queue) resolves true at once with no prompt. Otherwise the prompt opens (the preview) and this resolves true only
 *   after the owner's explicit confirm, false for Cancel. A confirm does not delete anything yet: `prepareWipe()` (called by `completeSignOut` once the Hub accepted the sign-out) wipes the queue, so
 *   a refused sign-out request loses nothing. If `completeSignOut` is ever reached WITHOUT the warning having run and the queue is not empty, `prepareWipe` answers `keepQueue` and the origin wipe skips the capture
 *   database: a queue is never deleted before the owner has been warned.
 * - A queue that belongs to another owner (`ownerConflict`) opens the second prompt by itself: Export as a file, Discard (the confirm step) or Decide later (nothing uploads, nothing is deleted).
 * - Export builds one unencrypted ZIP (`buildCaptureExport`) and hands it to `CAPTURE_EXPORT_SAVER`; it never deletes anything, and a failure leaves the queue untouched.
 */
@Injectable({ providedIn: 'root' })
export class SaveSphereCaptureGuard {
  private readonly control = inject(CAPTURE_QUEUE_CONTROL);
  private readonly save = inject(CAPTURE_EXPORT_SAVER);

  private readonly promptState = signal<CaptureQueuePromptState>(CLOSED_CAPTURE_QUEUE_PROMPT);
  /** What the dialog draws. */
  readonly prompt = this.promptState.asReadonly();
  private readonly exportMissingState = signal(0);
  /** Files that could not be read for the last export (said in the dialog). */
  readonly exportMissing = this.exportMissingState.asReadonly();

  private resolveSignOut: ((proceed: boolean) => void) | null = null;
  private discardOnSignOut = false;
  private otherOwnerDeferred = false;

  constructor() {
    const control = this.control;
    if (control !== null) {
      // The prompt for another account's captures opens once per conflict; "Decide later" keeps it closed for the rest of this page.
      effect(() => {
        if (!control.ownerConflict()) {
          this.otherOwnerDeferred = false;
          return;
        }
        untracked(() => {
          if (!this.otherOwnerDeferred) this.open('other-owner');
        });
      });
    }
  }

  /** Whether a queue exists on this build at all (the dialog host and the sign-in notice use it). */
  get available(): boolean {
    return this.control !== null;
  }

  // ---- Sign-out --------------------------------------------------------------------------------------------------------------------------------

  /** Resolves true when the sign-out may go on (nothing is waiting, or the owner confirmed deleting it) and false when the owner cancelled. */
  async confirmSignOut(): Promise<boolean> {
    const control = this.control;
    this.discardOnSignOut = false;
    if (control === null) return true;
    await control.refresh();
    if (summarizeCaptureQueue(control.entries()).count === 0) return true;
    if (this.promptState().type !== 'closed') return false;
    return new Promise<boolean>((resolve) => {
      this.resolveSignOut = resolve;
      this.open('sign-out');
    });
  }

  /**
   * Called by `completeSignOut` once the Hub accepted the sign-out: deletes the queue when the owner confirmed it, and says whether the origin wipe must leave the capture database alone (the warning
   * did not run and something is still waiting).
   */
  async prepareWipe(): Promise<{ readonly keepQueue: boolean }> {
    const control = this.control;
    if (control === null) return { keepQueue: false };
    if (this.discardOnSignOut) {
      this.discardOnSignOut = false;
      await control.wipe();
      return { keepQueue: false };
    }
    await control.refresh();
    return { keepQueue: control.count() > 0 };
  }

  // ---- The dialog's actions --------------------------------------------------------------------------------------------------------------------

  setConsent(value: boolean): void {
    this.dispatch({ type: 'consent', value });
  }

  /** Builds the file and saves it. Never deletes. */
  async exportQueue(): Promise<void> {
    const control = this.control;
    if (control === null || this.promptState().type !== 'warning') return;
    this.dispatch({ type: 'export-start' });
    try {
      const result = await buildCaptureExport(await control.readAll());
      this.exportMissingState.set(result.missingFiles);
      this.save(result.bytes, result.fileName);
      this.dispatch({ type: 'export-done' });
    } catch {
      this.dispatch({ type: 'export-failed' });
    }
  }

  cancel(): void {
    this.dispatch({ type: 'cancel' });
  }

  confirm(): void {
    this.dispatch({ type: 'confirm' });
  }

  // ---- Internals -------------------------------------------------------------------------------------------------------------------------------

  private open(kind: CaptureQueuePromptKind): void {
    const control = this.control;
    if (control === null) return;
    this.exportMissingState.set(0);
    this.dispatch({ type: 'open', kind, summary: summarizeCaptureQueue(control.entries()) });
  }

  private dispatch(event: CaptureQueuePromptEvent): void {
    const before = this.promptState();
    const { state, outcome } = reduceCaptureQueuePrompt(before, event);
    this.promptState.set(state);
    if (outcome === 'none' || before.type !== 'warning') return;
    if (before.kind === 'sign-out') {
      const resolve = this.resolveSignOut;
      this.resolveSignOut = null;
      this.discardOnSignOut = outcome === 'discard';
      resolve?.(outcome === 'discard');
      return;
    }
    // Another owner's queue.
    if (outcome === 'cancel') {
      this.otherOwnerDeferred = true;
      return;
    }
    const control = this.control;
    if (control !== null) void control.wipe().then(() => control.resumeAfterOwnerChange());
  }
}
