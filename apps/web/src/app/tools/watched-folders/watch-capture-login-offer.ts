import { Component, inject } from '@angular/core';
import { LOGIN_OFFER_TEXT, LOGIN_OFFER_TITLE } from '../../core/savesphere/savesphere-watch-capture';
import { WatchCaptureLoginOffer } from '../../core/savesphere/savesphere-watch-capture-login.service';

/**
 * The inline, non-pushy offer to start DUDE-DevTools at sign-in once a folder captures to SaveSphere (32-SS3, Milestone 910 part B; PD-194). "Turn on" uses the shell's existing setting; "Not now" is
 * remembered on this device. It never changes the setting by itself and shows nothing while the setting is on, unsupported (an unpackaged build) or declined.
 */
@Component({
  selector: 'app-watch-capture-login-offer',
  template: `
    @if (offer.visible()) {
      <section class="flex flex-col gap-1 rounded-sm border border-border bg-panel p-2" aria-labelledby="watch-login-offer-title" data-testid="watch-login-offer">
        <p id="watch-login-offer-title" class="text-ui font-semibold text-text">{{ title }}</p>
        <p class="text-ui text-text-muted">{{ text }}</p>
        <div class="flex flex-wrap items-center gap-2">
          <button type="button" class="rounded-sm border border-accent px-3 py-1 text-accent" data-testid="watch-login-turn-on" [disabled]="offer.busy()" (click)="offer.turnOn()">Turn on</button>
          <button type="button" class="rounded-sm border border-border px-3 py-1 text-text" data-testid="watch-login-not-now" (click)="offer.notNow()">Not now</button>
        </div>
        @if (offer.error()) { <p role="alert" class="text-ui-xs text-error" data-testid="watch-login-error">{{ offer.error() }}</p> }
      </section>
    }
  `,
})
export class WatchCaptureLoginOfferComponent {
  protected readonly offer = inject(WatchCaptureLoginOffer);
  protected readonly title = LOGIN_OFFER_TITLE;
  protected readonly text = LOGIN_OFFER_TEXT;
  constructor() { void this.offer.refresh(); }
}
