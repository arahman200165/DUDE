import { Component, effect, inject, untracked } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router, RouterLink, RouterLinkActive } from '@angular/router';
import { filter, map } from 'rxjs';
import { badgeLabel, badgeText } from '../../../core/savesphere/savesphere-inbox';
import { SaveSphereInboxStore } from '../../../core/savesphere/savesphere-inbox.store';

/**
 * The sidebar's "Inbox" link and its count badge (32-SS3, Milestone 899, Hub web only). The sidebar renders it inside an `@defer (on immediate)` block, so the inbox store and its view model are a lazy chunk
 * and not part of the initial bundle (Milestone 904). The count is read once on first render and again after a navigation when the last read is over a minute old; the inbox page refreshes it after every triage.
 */
@Component({
  selector: 'app-savesphere-sidebar-inbox-link',
  imports: [RouterLink, RouterLinkActive],
  host: { class: 'contents' },
  templateUrl: './savesphere-sidebar-inbox-link.html',
})
export class SaveSphereSidebarInboxLink {
  private readonly router = inject(Router);
  protected readonly inbox = inject(SaveSphereInboxStore);
  protected readonly badgeText = badgeText;
  protected readonly badgeLabel = badgeLabel;

  private lastCount = 0;
  private readonly currentUrl = toSignal(
    this.router.events.pipe(
      filter((event): event is NavigationEnd => event instanceof NavigationEnd),
      map((event) => event.urlAfterRedirects),
    ),
    { initialValue: this.router.url },
  );

  /** Keeps the badge fresh without polling: once at start and again on a navigation when the last read is over a minute old. */
  private readonly countRefresh = effect(() => {
    this.currentUrl();
    if (!this.inbox.available) return;
    const now = Date.now();
    if (now - this.lastCount < 60_000) return;
    this.lastCount = now;
    untracked(() => void this.inbox.refreshCount());
  });
}
