import { Component, computed, inject, input, output } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { SaveSphereError } from '../../../core/savesphere/savesphere.port';
import { StatusGlyph } from '../../../shared/components/status-glyph/status-glyph';

/** Failures a retry cannot fix: the host has no SaveSphere, the session is gone (sign in), the Hub was moved away, or the item does not exist. */
const NO_RETRY: ReadonlySet<string> = new Set(['unavailable', 'unauthorized', 'transferred', 'not-found']);

/**
 * An honest failure block for a screen or a section: the sentence for what happened (a Hub that did not answer is "could not be reached", never a spinner),
 * a Retry when retrying can help, and a way back in when the owner session expired. The text comes only from `SaveSphereError.message` (fixed sentences).
 */
@Component({
  selector: 'app-savesphere-notice',
  imports: [StatusGlyph, RouterLink],
  template: `
    <div class="rounded-sm border border-border bg-panel-elevated px-2 py-1.5 text-ui" role="alert" [attr.data-error-kind]="error().kind">
      <p class="flex items-start gap-1.5 text-error">
        <app-status-glyph class="mt-0.5" [kind]="error().kind === 'unavailable' ? 'info' : 'error'" />
        <span>{{ error().message }}</span>
      </p>
      <div class="mt-1 flex items-center gap-2">
        @if (retryable()) {
          <button type="button" class="dude-chip dude-chip-off" (click)="retry.emit()">Retry</button>
        }
        @if (error().kind === 'unauthorized') {
          <a routerLink="/hub/sign-in" [queryParams]="{ returnUrl: returnUrl() }" class="dude-chip dude-chip-on">Sign in</a>
        }
      </div>
    </div>
  `,
})
export class SaveSphereNotice {
  readonly error = input.required<SaveSphereError>();
  readonly retry = output<void>();
  private readonly router = inject(Router);

  protected readonly retryable = computed(() => !NO_RETRY.has(this.error().kind));
  protected returnUrl(): string {
    return this.router.url;
  }
}
