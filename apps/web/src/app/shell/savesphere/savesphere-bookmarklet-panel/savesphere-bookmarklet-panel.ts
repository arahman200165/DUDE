import { DOCUMENT } from '@angular/common';
import { Component, computed, inject } from '@angular/core';
import { DomSanitizer, type SafeUrl } from '@angular/platform-browser';
import { bookmarkletHref, bookmarkletSource } from '../../../core/savesphere/savesphere-capture-bookmarklet';
import { CopyButton } from '../../../shared/components/copy-button/copy-button';
import { Disclosure } from '../../../shared/components/disclosure/disclosure';

/**
 * "Capture from browser" (32-SS3, Milestone 899 part B; PD-189): the bookmarklet for the current Hub origin, as a draggable link and a Copy button. The snippet opens this Hub's own
 * capture page in a popup, so it needs no token, no secret and no CORS (it never calls the Hub from the page you are on). The code is built by `bookmarkletHref` from `location.origin` when this
 * renders (never stored); the one `bypassSecurityTrustUrl` below is for that generated string only, whose single variable is a validated bare origin. The link does nothing when clicked here:
 * it is meant to be dragged to the bookmarks bar, or copied into a new bookmark's address.
 */
@Component({
  selector: 'app-savesphere-bookmarklet-panel',
  imports: [CopyButton, Disclosure],
  templateUrl: './savesphere-bookmarklet-panel.html',
})
export class SaveSphereBookmarkletPanel {
  private readonly sanitizer = inject(DomSanitizer);
  private readonly origin = inject(DOCUMENT).location.origin;

  protected readonly source = computed(() => bookmarkletSource(this.origin));
  protected readonly href = computed(() => bookmarkletHref(this.origin));
  protected readonly safeHref = computed<SafeUrl | null>(() => {
    const href = this.href();
    return href === null ? null : this.sanitizer.bypassSecurityTrustUrl(href);
  });

  /** Clicking would run the snippet on the Hub's own page, which is pointless: say what to do instead. */
  protected onClick(event: Event): void {
    event.preventDefault();
  }
}
