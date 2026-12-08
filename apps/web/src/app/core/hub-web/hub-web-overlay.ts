import { Component, computed, inject } from '@angular/core';
import { HubStepUpService } from '../hub/hub-step-up.service';
import { HubStepUpDialog } from '../../shared/components/hub-step-up-dialog/hub-step-up-dialog';
import { HubConflictDialog } from '../../shared/components/hub-conflict-dialog/hub-conflict-dialog';
import { CaptureQueueDialog, type CaptureQueueDialogView } from '../../shared/components/capture-queue-dialog/capture-queue-dialog';
import { SaveSphereCaptureGuard } from '../savesphere/savesphere-capture-sign-out.service';
import {
  CAPTURE_EXPORT_UNENCRYPTED_WARNING, describeDiscardConsent, describePromptBody, describePromptTitle, describeUnsentStates, type CaptureQueuePromptState,
} from '../savesphere/savesphere-capture-sign-out';
import { HubWebFeedback } from './hub-web-feedback';

/** What the capture queue dialog draws for a prompt state (null while closed). */
export function captureQueueDialogView(state: CaptureQueuePromptState, missingFiles: number): CaptureQueueDialogView | null {
  if (state.type !== 'warning') return null;
  const signOut = state.kind === 'sign-out';
  return {
    title: describePromptTitle(state.kind, state.summary),
    body: describePromptBody(state.kind),
    states: describeUnsentStates(state.summary),
    unencryptedWarning: CAPTURE_EXPORT_UNENCRYPTED_WARNING,
    consentText: describeDiscardConsent(state.summary, state.kind),
    consent: state.consent,
    exporting: state.exporting,
    exported: state.exported,
    error: state.error,
    exportNote: missingFiles > 0 ? `${missingFiles} ${missingFiles === 1 ? 'file' : 'files'} could not be read and ${missingFiles === 1 ? 'is' : 'are'} not in it.` : '',
    cancelLabel: signOut ? 'Cancel' : 'Decide later',
    confirmLabel: signOut ? 'Sign out and delete' : 'Discard these captures',
  };
}

/**
 * Mounted once by `startHubWebRuntime` (outside the shell, so no shell file changes): the notices the Hub web sync
 * raises, the conflict dialog and the owner step-up prompt. Conflicts and prompts are shown one at a time, oldest first.
 */
@Component({
  selector: 'app-hub-web-overlay',
  imports: [CaptureQueueDialog, HubConflictDialog, HubStepUpDialog],
  template: `
    @if (feedback.toasts().length > 0) {
      <div class="fixed bottom-4 left-4 z-50 flex max-w-lg flex-col gap-2" role="status" aria-live="polite">
        @for (toast of feedback.toasts(); track toast.id) {
          <div class="flex items-start gap-3 rounded-sm border bg-panel px-3 py-2 text-ui text-text shadow-lg"
            [class.border-error]="toast.kind === 'error'" [class.border-border]="toast.kind !== 'error'" data-testid="hub-toast">
            <span>{{ toast.text }}</span>
            <button type="button" class="ml-auto underline" (click)="feedback.dismiss(toast.id)">Dismiss</button>
          </div>
        }
      </div>
    }
    @if (feedback.conflicts()[0]; as conflict) {
      <app-hub-conflict-dialog [request]="conflict" (chosen)="conflict.resolve($event)" />
    }
    <!-- Keyed by request, so a re-ask after a refused password is a fresh dialog with an empty field. -->
    <!-- The unsent-captures warning of sign-out and the other-account prompt (PD-187); shown above the step-up prompt, which never overlaps it. -->
    @if (captureView(); as view) {
      <app-capture-queue-dialog [view]="view" (exportRequested)="captures.exportQueue()" (consentChange)="captures.setConsent($event)" (cancelled)="captures.cancel()" (confirmed)="captures.confirm()" />
    }
    @for (request of stepUpRequest(); track request) {
      <app-hub-step-up-dialog [message]="request.message" (submitted)="request.resolve($event)" (cancelled)="request.resolve(null)" />
    }
  `,
})
export class HubWebOverlay {
  protected readonly feedback = inject(HubWebFeedback);
  private readonly stepUp = inject(HubStepUpService);
  protected readonly captures = inject(SaveSphereCaptureGuard);
  protected readonly captureView = computed(() => captureQueueDialogView(this.captures.prompt(), this.captures.exportMissing()));
  protected readonly stepUpRequest = computed(() => {
    const request = this.stepUp.pending();
    return request === null ? [] : [request];
  });
}
