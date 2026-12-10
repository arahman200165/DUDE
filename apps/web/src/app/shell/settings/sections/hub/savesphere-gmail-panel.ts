import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import type { GmailConsentStart, MailConnectionsResponse } from '@dude-devtools/contracts/hub';
import { GMAIL_CONNECTIONS_MAX } from '@dude-devtools/contracts/hub';
import { HubAdminError } from '../../../../core/hub/hub-admin.port';
import { HUB_ADMIN } from '../../../../core/hub/hub-admin.token';
import {
  CONSENT_POLL_INTERVAL_MS, GMAIL_READ_ONLY_NOTE, GMAIL_TESTING_STATUS_NOTE, MAIL_CONNECTION_REMOVE_ACTION, REMOVE_GMAIL_CONSEQUENCES, connectionErrorWords, isSafeConsentUrl, pollOutcomeWords,
  toConsentOutcome, toGmailConnectionView, toGmailLinkView, validateGmailLabel,
} from '../../../../core/savesphere/savesphere-mail-connections';
import { SaveSphereConnectionState } from './savesphere-connection-state';

/**
 * Settings > SaveSphere > Gmail (32-SS3, Milestone 908 part B; PD-192) over the Gmail connector of Milestone 907 part A. Hub web only: the panel renders nothing where the port has no connection methods.
 *
 * - **Linking.** The Hub reuses the owner's own Google sign-in client, so the panel shows the exact redirect address to register on it, the state of that client and the Testing-status warning (a client in
 *   "Testing" status loses the sign-in after 7 days). "Link a Gmail account" asks the Hub for Google's sign-in address (the Hub asks for the password first: step-up); the owner continues through a link that
 *   opens a NEW tab (a click of the owner's, so no pop-up blocker), and the panel asks the Hub every few seconds where the consent stands. Only an https address is ever offered as that link.
 * - **Removing (Destructive-Action Contract; `remote-write` and `secret-management`).** The Hub route has no preview, so the two steps are client-side: "Remove..." only shows what will happen; only
 *   "Remove connection" in that preview calls the Hub, once. Notes already saved stay.
 * - Every state is a word plus a glyph and colour; every error is a fixed sentence by closed code; results go to a polite live region.
 */
@Component({
  selector: 'app-savesphere-gmail-panel',
  imports: [SaveSphereConnectionState],
  template: `
    @if (supported) {
      <section data-setting class="flex flex-col gap-2" data-testid="gmail" aria-labelledby="gmail-h">
        <h3 id="gmail-h" class="text-ui-sm font-semibold text-text">Gmail</h3>
        <p class="text-ui text-text-muted">Watch one label in your Gmail. Putting that label on a message (or any reply in the thread) saves the whole thread to your SaveSphere inbox. {{ readOnlyNote }}</p>

        @if (loadError()) { <p class="text-ui text-error" role="alert" data-testid="gmail-load-error">{{ loadError() }}</p> }
        @if (link(); as l) {
          <div class="flex flex-col gap-1 rounded-sm border border-border bg-panel p-2" data-testid="gmail-client">
            <p class="text-ui text-text" data-testid="gmail-client-state">{{ l.clientWords }}</p>
            @if (l.redirectUri; as uri) {
              <p class="text-ui text-text-muted">Add this exact address under "Authorised redirect URIs" on your Google OAuth client, then save it there:</p>
              <code class="break-all rounded-sm border border-border bg-bg px-2 py-1 font-mono text-ui text-text" data-testid="gmail-redirect-uri">{{ uri }}</code>
            }
            <p class="text-ui text-text-muted" data-testid="gmail-testing-note">{{ testingNote }}</p>
            <p class="text-ui-sm text-text-muted">{{ l.intervalWords }}</p>
          </div>
        }

        <ul class="flex flex-col gap-2" aria-label="Linked Gmail accounts" data-testid="gmail-list">
          @for (c of views(); track c.id) {
            <li class="flex flex-col gap-1 rounded-sm border border-border bg-panel p-2" data-testid="gmail-row" [attr.data-id]="c.id">
              <div class="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <span class="text-ui font-semibold text-text" data-testid="gmail-account">{{ c.account }}</span>
                <app-savesphere-connection-state [state]="c.state" />
              </div>
              <p class="text-ui text-text-muted">Watching the label <strong class="text-text" data-testid="gmail-label">{{ c.label }}</strong> ({{ c.labelFound }}). Last checked {{ c.lastChecked }}.</p>
              <p class="text-ui-sm text-text-muted">{{ c.counts }}</p>
              @if (c.error; as problem) { <p class="text-ui text-error" data-testid="gmail-row-error">Problem: {{ problem }}</p> }
              @for (w of c.warnings; track w) { <p class="text-ui text-warning" data-testid="gmail-row-warning">Note: {{ w }}</p> }
              @if (editing() === c.id) {
                <form class="flex flex-wrap items-end gap-2" (submit)="$event.preventDefault(); saveLabel(c.id)">
                  <label class="flex flex-col gap-1 text-ui text-text" [attr.for]="'gmail-edit-' + c.id">New label name
                    <input [attr.id]="'gmail-edit-' + c.id" type="text" class="rounded-sm border border-border bg-bg px-2 py-1 text-text" data-testid="gmail-edit-label" autocomplete="off" spellcheck="false"
                      [value]="labelDraft()" [attr.aria-invalid]="labelProblem() ? 'true' : null" (input)="labelDraft.set($any($event.target).value)" />
                  </label>
                  <button type="submit" class="rounded-sm border border-accent px-2 py-0.5 text-ui text-accent hover:bg-accent/10 disabled:opacity-50" data-testid="gmail-edit-save" [disabled]="busy() || labelProblem() !== null">Save label</button>
                  <button type="button" class="rounded-sm border border-border px-2 py-0.5 text-ui text-text hover:bg-panel-elevated" data-testid="gmail-edit-cancel" (click)="editing.set(null)">Cancel</button>
                </form>
                @if (labelProblem(); as problem) { <p class="text-ui-sm text-text-muted" data-testid="gmail-edit-problem">{{ problem }}</p> }
              }
              <div class="flex flex-wrap gap-2">
                <button type="button" class="rounded-sm border border-border px-2 py-0.5 text-ui text-text hover:bg-panel-elevated disabled:opacity-50" data-testid="gmail-toggle" [disabled]="busy()" (click)="toggle(c.id, !c.enabled)">{{ c.toggleLabel }}</button>
                <button type="button" class="rounded-sm border border-border px-2 py-0.5 text-ui text-text hover:bg-panel-elevated disabled:opacity-50" data-testid="gmail-poll" [disabled]="busy() || !c.enabled" (click)="poll(c.id)">Poll now</button>
                <button type="button" class="rounded-sm border border-border px-2 py-0.5 text-ui text-text hover:bg-panel-elevated disabled:opacity-50" data-testid="gmail-change-label" [disabled]="busy()" (click)="startEdit(c.id, c.label)">Change label</button>
                <button type="button" class="rounded-sm border border-error px-2 py-0.5 text-ui text-error hover:bg-error/10 disabled:opacity-50" data-testid="gmail-remove" [attr.aria-label]="'Remove ' + c.account" [disabled]="busy()" (click)="previewRemove(c.id)">Remove…</button>
              </div>
              @if (removing() === c.id) {
                <div role="alertdialog" aria-labelledby="gmail-remove-h" class="flex flex-col gap-2 rounded-sm border border-error bg-bg p-2" data-testid="gmail-remove-preview">
                  <h4 id="gmail-remove-h" class="text-ui font-semibold text-text">Remove {{ c.account }}?</h4>
                  <p class="text-ui text-text-muted">Nothing has been changed yet. Removing will do the following:</p>
                  <ul class="flex list-disc flex-col gap-0.5 pl-4 text-ui text-text">
                    @for (line of consequences; track line) { <li data-testid="gmail-remove-line">{{ line }}</li> }
                  </ul>
                  <div class="flex flex-wrap gap-2">
                    <button type="button" class="rounded-sm border border-error px-3 py-1 text-ui font-semibold text-error hover:bg-error/10 disabled:opacity-50" data-testid="gmail-remove-apply" [disabled]="busy()" (click)="confirmRemove(c.id)">Remove connection</button>
                    <button type="button" class="rounded-sm border border-border px-2 py-0.5 text-ui text-text hover:bg-panel-elevated disabled:opacity-50" data-testid="gmail-remove-cancel" [disabled]="busy()" (click)="removing.set(null)">Keep it</button>
                  </div>
                </div>
              }
            </li>
          }
        </ul>
        @if (loaded() && views().length === 0) { <p class="text-ui text-text-muted" data-testid="gmail-empty">No Gmail account is linked yet.</p> }

        <form class="flex flex-col gap-2 rounded-sm border border-border bg-panel p-2" data-testid="gmail-link-form" aria-labelledby="gmail-link-h" autocomplete="off" (submit)="$event.preventDefault(); start()">
          <h4 id="gmail-link-h" class="text-ui font-semibold text-text">Link a Gmail account</h4>
          <label class="flex flex-col gap-1 text-ui text-text" for="gmail-link-label">Label to watch
            <input id="gmail-link-label" type="text" class="rounded-sm border border-border bg-bg px-2 py-1 text-text" data-testid="gmail-link-label" autocomplete="off" spellcheck="false"
              [value]="newLabel()" [attr.aria-invalid]="newLabelProblem() ? 'true' : null" (input)="newLabel.set($any($event.target).value)" />
          </label>
          @if (newLabelProblem(); as problem) { <p class="text-ui-sm text-text-muted" data-testid="gmail-link-problem">{{ problem }}</p> }
          <p class="text-ui-sm text-text-muted">Create the label in Gmail first if it does not exist. Use one you made yourself, not Inbox or Starred.</p>
          <div>
            <button type="submit" class="rounded-sm border border-accent px-3 py-1 text-ui text-accent hover:bg-accent/10 disabled:opacity-50" data-testid="gmail-link" [disabled]="!canLink()">Link a Gmail account</button>
          </div>
          @if (link()?.full) { <p class="text-ui-sm text-text-muted" data-testid="gmail-full">The Hub holds at most {{ max }} Gmail accounts. Remove one to link another.</p> }
        </form>

        @if (consent(); as c) {
          <div class="flex flex-col gap-1 rounded-sm border border-accent bg-panel p-2" data-testid="gmail-consent">
            <p class="text-ui text-text">Continue at Google to approve read-only access. This page keeps checking and will say when it is done.</p>
            <a class="w-fit rounded-sm border border-accent px-3 py-1 text-ui font-semibold text-accent hover:bg-accent/10" data-testid="gmail-consent-link" [href]="c.url" target="_blank" rel="noopener noreferrer">Continue to Google (opens a new tab)</a>
            <div class="flex flex-wrap gap-2">
              <button type="button" class="rounded-sm border border-border px-2 py-0.5 text-ui text-text hover:bg-panel-elevated disabled:opacity-50" data-testid="gmail-consent-check" [disabled]="checking()" (click)="checkConsent()">Check now</button>
              <button type="button" class="rounded-sm border border-border px-2 py-0.5 text-ui text-text hover:bg-panel-elevated" data-testid="gmail-consent-cancel" (click)="cancelConsent()">Stop waiting</button>
            </div>
          </div>
        }

        <div aria-live="polite" role="status" class="flex flex-col gap-1" data-testid="gmail-status">
          @if (notice()) { <p class="text-ui text-success" data-testid="gmail-notice">{{ notice() }}</p> }
          @if (error()) { <p class="text-ui text-error" data-testid="gmail-error">{{ error() }}</p> }
        </div>
      </section>
    }
  `,
})
export class SaveSphereGmailPanel {
  private readonly admin = inject(HUB_ADMIN);
  private timer: ReturnType<typeof setInterval> | undefined;

  protected readonly supported = this.admin.listMailConnections !== undefined && this.admin.startGmailConsent !== undefined;
  protected readonly readOnlyNote = GMAIL_READ_ONLY_NOTE;
  protected readonly testingNote = GMAIL_TESTING_STATUS_NOTE;
  protected readonly consequences = REMOVE_GMAIL_CONSEQUENCES;
  protected readonly max = GMAIL_CONNECTIONS_MAX;
  /** The Destructive-Action Contract tag of removing a connection, for the boundary spec and the gate. */
  protected readonly removeAction = MAIL_CONNECTION_REMOVE_ACTION;

  protected readonly response = signal<MailConnectionsResponse | null>(null);
  protected readonly loaded = signal(false);
  protected readonly loadError = signal('');
  protected readonly busy = signal(false);
  protected readonly notice = signal('');
  protected readonly error = signal('');
  protected readonly editing = signal<string | null>(null);
  protected readonly labelDraft = signal('');
  protected readonly removing = signal<string | null>(null);
  protected readonly newLabel = signal('');
  protected readonly consent = signal<{ readonly pendingId: string; readonly url: string; readonly expiresAt: number } | null>(null);
  protected readonly checking = signal(false);

  protected readonly views = computed(() => (this.response()?.connections ?? []).map(toGmailConnectionView));
  protected readonly link = computed(() => { const r = this.response(); return r === null ? null : toGmailLinkView(r, GMAIL_CONNECTIONS_MAX); });
  protected readonly labelProblem = computed(() => validateGmailLabel(this.labelDraft()));
  protected readonly newLabelProblem = computed(() => (this.newLabel().trim() === '' ? null : validateGmailLabel(this.newLabel())));
  protected readonly canLink = computed(() => {
    const l = this.link();
    return l !== null && l.ready && !l.full && this.consent() === null && !this.busy() && (this.newLabel().trim() === '' || this.newLabelProblem() === null);
  });

  constructor() {
    inject(DestroyRef).onDestroy(() => this.stopPolling());
    if (this.supported) void this.load();
  }

  protected async load(): Promise<void> {
    try {
      const response = await this.admin.listMailConnections!();
      this.response.set(response);
      if (this.newLabel() === '') this.newLabel.set(response.defaultLabel);
      this.loadError.set('');
    } catch (e) {
      this.loadError.set(connectionErrorWords(e instanceof HubAdminError ? e.code : '', ''));
    } finally {
      this.loaded.set(true);
    }
  }

  /** Runs one owner action: clears the messages, blocks other actions meanwhile and words a failure by its closed code. */
  private async act(doing: string, run: () => Promise<void>): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    this.notice.set('');
    this.error.set('');
    try {
      await run();
    } catch (e) {
      this.error.set(connectionErrorWords(e instanceof HubAdminError ? e.code : '', doing));
      if (e instanceof HubAdminError && e.code === 'not-found') await this.load();
    } finally {
      this.busy.set(false);
    }
  }

  protected toggle(id: string, enabled: boolean): Promise<void> {
    return this.act('Try again.', async () => {
      await this.admin.setMailConnectionEnabled!(id, enabled);
      this.notice.set(enabled ? 'Resumed. The mailbox is checked again every few minutes.' : 'Paused. Nothing is checked until you resume.');
      await this.load();
    });
  }

  protected poll(id: string): Promise<void> {
    return this.act('Try again.', async () => {
      const result = await this.admin.pollMailConnection!(id);
      const counts = result.counts;
      this.notice.set(`${pollOutcomeWords(result.outcome)}${counts === null ? '' : ` ${counts.captured} saved, ${counts.duplicates} already saved.`}`);
      await this.load();
    });
  }

  protected startEdit(id: string, label: string): void {
    this.removing.set(null);
    this.labelDraft.set(label);
    this.editing.set(id);
  }

  protected saveLabel(id: string): Promise<void> {
    if (this.labelProblem() !== null) return Promise.resolve();
    const name = this.labelDraft().trim();
    return this.act('Try again.', async () => {
      await this.admin.setMailConnectionLabel!(id, name);
      this.editing.set(null);
      this.notice.set('Label changed. The next check starts from that label.');
      await this.load();
    });
  }

  /** Step one of removal: only shows what will happen. */
  protected previewRemove(id: string): void {
    this.editing.set(null);
    this.removing.set(id);
  }

  /** Step two: the one call that removes the connection. */
  protected confirmRemove(id: string): Promise<void> {
    if (this.removing() !== id) return Promise.resolve();
    return this.act('Try again.', async () => {
      const result = await this.admin.removeMailConnection!(id);
      this.removing.set(null);
      this.notice.set(result.revoked ? 'Removed. Google was asked to revoke the access, and the stored sign-in is deleted.' : 'Removed and the stored sign-in is deleted. Google could not be asked to revoke it; you can remove DUDE-DevTools under third-party access in your Google account.');
      await this.load();
    });
  }

  protected start(): Promise<void> {
    if (!this.canLink()) return Promise.resolve();
    const labelName = this.newLabel().trim();
    return this.act('Try again.', async () => {
      const started: GmailConsentStart = await this.admin.startGmailConsent!(labelName === '' ? {} : { labelName });
      if (!isSafeConsentUrl(started.authorizationUrl)) {
        this.error.set('The Hub gave an address that is not a secure sign-in link, so it was not opened.');
        return;
      }
      this.consent.set({ pendingId: started.pendingId, url: started.authorizationUrl, expiresAt: Date.parse(started.expiresAt) });
      this.notice.set('Ready. Continue to Google, approve read-only access, then come back to this page.');
      this.startPolling();
    });
  }

  protected cancelConsent(): void {
    this.stopPolling();
    this.consent.set(null);
    this.notice.set('Stopped waiting. If you already approved at Google, the account appears after a refresh.');
    void this.load();
  }

  protected async checkConsent(): Promise<void> {
    const current = this.consent();
    if (current === null || this.checking() || this.admin.gmailConsentStatus === undefined) return;
    this.checking.set(true);
    try {
      const outcome = toConsentOutcome('gmail', await this.admin.gmailConsentStatus(current.pendingId));
      if (outcome.kind === 'waiting') return;
      this.stopPolling();
      this.consent.set(null);
      if (outcome.kind === 'done') {
        this.notice.set('Gmail account linked. The label is checked every few minutes.');
        await this.load();
      } else {
        this.error.set(outcome.message);
      }
    } catch {
      // A failed check while waiting is not the end of the consent: the next tick asks again.
    } finally {
      this.checking.set(false);
    }
  }

  private startPolling(): void {
    this.stopPolling();
    this.timer = setInterval(() => void this.checkConsent(), CONSENT_POLL_INTERVAL_MS);
  }

  private stopPolling(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }
}
