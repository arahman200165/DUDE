import { CdkTrapFocus } from '@angular/cdk/a11y';
import { Component, input, output } from '@angular/core';

/** What the dialog draws (the Hub web overlay builds it from the capture guard's state; this primitive names no service). Every string is fixed text. */
export interface CaptureQueueDialogView {
  readonly title: string;
  readonly body: string;
  /** "2 waiting to upload, 1 failed". */
  readonly states: string;
  readonly unencryptedWarning: string;
  readonly consentText: string;
  readonly consent: boolean;
  readonly exporting: boolean;
  readonly exported: boolean;
  readonly error: string | null;
  /** Said after an export in which some files could not be read; empty otherwise. */
  readonly exportNote: string;
  readonly cancelLabel: string;
  readonly confirmLabel: string;
}

/**
 * The capture queue's warning dialog (32-SS3, Milestone 900 part B; PD-187): the unsent captures, Export as a file, a way out (Cancel or Decide later) and the destructive confirm. It is an `alertdialog`
 * with a focus trap; the focus starts on the safe way out (`cdkFocusInitial`), never on the delete button, which stays disabled until the consent line is ticked. Escape cancels. It deletes nothing:
 * it only emits.
 */
@Component({
  selector: 'app-capture-queue-dialog',
  imports: [CdkTrapFocus],
  template: `
    <div class="fixed inset-0 z-50 flex items-center justify-center bg-bg/70">
      <section cdkTrapFocus cdkTrapFocusAutoCapture role="alertdialog" aria-modal="true" aria-labelledby="capture-queue-title" aria-describedby="capture-queue-body"
        class="w-136 max-w-[90vw] rounded-sm border border-border bg-panel p-4 text-text shadow-lg" data-testid="capture-queue-dialog" (keydown.escape)="cancelled.emit()">
        <h2 id="capture-queue-title" class="text-sm font-semibold">{{ view().title }}</h2>
        <div id="capture-queue-body" class="mt-1 flex flex-col gap-2 text-ui-sm text-text-muted">
          <p>{{ view().body }}</p>
          <p data-testid="capture-queue-states" class="text-text">{{ view().states }}</p>
        </div>
        <div class="mt-3 flex flex-col gap-1 rounded-sm border border-border bg-panel-elevated p-2 text-ui-sm">
          <p class="text-text-muted" data-testid="capture-queue-unencrypted">{{ view().unencryptedWarning }}</p>
          <div>
            <button type="button" class="rounded-sm border border-accent px-3 py-1 text-ui-sm text-accent hover:bg-panel disabled:opacity-50" data-testid="capture-queue-export"
              [disabled]="view().exporting" (click)="exportRequested.emit()">{{ view().exporting ? 'Making the file…' : 'Export as a file' }}</button>
          </div>
          <div aria-live="polite" role="status">
            @if (view().exported) { <p class="text-success" data-testid="capture-queue-exported">The file was saved to your downloads. {{ view().exportNote }}</p> }
          </div>
          @if (view().error; as message) { <p class="text-error" role="alert" data-testid="capture-queue-error">{{ message }}</p> }
        </div>
        <label class="mt-3 flex items-start gap-2 text-ui-sm text-text" data-testid="capture-queue-consent-label">
          <input type="checkbox" class="mt-0.5" data-testid="capture-queue-consent" [checked]="view().consent" (change)="consentChange.emit($any($event.target).checked)" />
          <span>{{ view().consentText }}</span>
        </label>
        <div class="mt-4 flex flex-wrap justify-end gap-2 border-t border-border pt-3">
          <button type="button" cdkFocusInitial class="rounded-sm border border-border px-3 py-1 text-ui-sm hover:bg-panel-elevated" data-testid="capture-queue-cancel" (click)="cancelled.emit()">{{ view().cancelLabel }}</button>
          <button type="button" class="rounded-sm border border-error px-3 py-1 text-ui-sm font-semibold text-error hover:bg-panel-elevated disabled:opacity-50" data-testid="capture-queue-confirm"
            [disabled]="!view().consent || view().exporting" (click)="confirmed.emit()">{{ view().confirmLabel }}</button>
        </div>
      </section>
    </div>
  `,
})
export class CaptureQueueDialog {
  readonly view = input.required<CaptureQueueDialogView>();
  readonly exportRequested = output<void>();
  readonly cancelled = output<void>();
  readonly consentChange = output<boolean>();
  readonly confirmed = output<void>();
}
