import { Component, computed, inject, signal } from '@angular/core';
import type { MailSettingsResponse } from '@dude-devtools/contracts/hub';
import { HUB_ADMIN } from '../../../../core/hub/hub-admin.token';
import { describeHubError } from '../../../hub/hub-utils';
import { toMailStatusView } from '../../../../core/savesphere/savesphere-mail';

/**
 * Settings > SaveSphere > Mail: what the Hub has done with mail sent to `save@` (32-SS3, Milestone 907 part B; PD-192). Counts only, from `GET /api/v1/savesphere/settings/mail`: accepted and repeated
 * messages, how many were dropped and why (each closed reason in plain words), and when mail last arrived. It never shows an address, a subject or a body, because the Hub keeps none of them. Hub web only.
 */
@Component({
  selector: 'app-savesphere-mail-status-panel',
  template: `
    @if (supported) {
      <section data-setting class="flex flex-col gap-2" data-testid="mail-status" aria-labelledby="mail-status-h">
        <h3 id="mail-status-h" class="text-ui-sm font-semibold text-text">Mail to save@</h3>
        <p class="text-ui text-text-muted">
          Forward or send an email to your save@ address and it becomes a note in your inbox, with replies added to the same note. Only senders on the allowlist below are kept. These are counts only: the
          Hub never lists the sender or the subject of a message it did not keep.
        </p>
        @if (error()) { <p class="text-ui text-error" role="alert" data-testid="mail-status-error">{{ error() }}</p> }
        @if (view(); as v) {
          @if (v.nothingYet) { <p class="text-ui text-text-muted" data-testid="mail-status-empty">No mail has arrived yet.</p> }
          <dl class="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-ui" data-testid="mail-counters">
            <dt class="text-text-muted">Saved as notes</dt><dd class="text-text" data-testid="mail-accepted">{{ v.accepted }}</dd>
            <dt class="text-text-muted">Already saved (repeats)</dt><dd class="text-text" data-testid="mail-duplicates">{{ v.duplicates }}</dd>
            <dt class="text-text-muted">Not kept</dt><dd class="text-text" data-testid="mail-dropped">{{ v.droppedTotal }}</dd>
            <dt class="text-text-muted">Last message received</dt><dd class="text-text" data-testid="mail-last-received">{{ v.lastReceived }}</dd>
            <dt class="text-text-muted">Last message saved</dt><dd class="text-text" data-testid="mail-last-accepted">{{ v.lastAccepted }}</dd>
          </dl>
          <div class="flex flex-col gap-1" data-testid="mail-reasons">
            <h4 class="text-ui font-semibold text-text">Why mail was not kept</h4>
            <ul class="flex flex-col gap-1">
              @for (row of v.reasons; track row.key) {
                <li class="flex flex-wrap items-baseline gap-x-3 rounded-sm border border-border bg-panel px-2 py-1 text-ui" data-testid="mail-reason" [attr.data-reason]="row.key">
                  <span class="min-w-8 font-mono text-text" data-testid="mail-reason-count">{{ row.count }}</span>
                  <span class="text-text">{{ row.label }}</span>
                  <span class="text-ui-sm text-text-muted">{{ row.hint }}</span>
                </li>
              }
            </ul>
          </div>
        } @else if (loaded() && !error()) {
          <p class="text-ui text-text-muted">The Hub has no mail counters yet.</p>
        }
        <div>
          <button type="button" class="rounded-sm border border-border px-2 py-0.5 text-ui text-text hover:bg-panel-elevated disabled:opacity-50" data-testid="mail-status-refresh" [disabled]="loading()" (click)="load()">{{ loading() ? 'Refreshing…' : 'Refresh' }}</button>
        </div>
      </section>
    }
  `,
})
export class SaveSphereMailStatusPanel {
  private readonly admin = inject(HUB_ADMIN);

  protected readonly supported = this.admin.getMailSettings !== undefined;
  private readonly settings = signal<MailSettingsResponse | null>(null);
  protected readonly view = computed(() => {
    const settings = this.settings();
    return settings === null ? null : toMailStatusView(settings);
  });
  protected readonly loaded = signal(false);
  protected readonly loading = signal(false);
  protected readonly error = signal('');

  constructor() {
    if (this.supported) void this.load();
  }

  protected async load(): Promise<void> {
    if (this.loading() || this.admin.getMailSettings === undefined) return;
    this.loading.set(true);
    this.error.set('');
    try {
      this.settings.set(await this.admin.getMailSettings());
    } catch (e) {
      this.error.set(describeHubError(e).message);
    } finally {
      this.loading.set(false);
      this.loaded.set(true);
    }
  }
}
