import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import type { GraphAuthority, GraphConnection, GraphConnectionsResponse, GraphFolder } from '@dude-devtools/contracts/hub';
import { HubAdminError } from '../../../../core/hub/hub-admin.port';
import { HUB_ADMIN } from '../../../../core/hub/hub-admin.token';
import {
  CONSENT_POLL_INTERVAL_MS, EMPTY_GRAPH_LINK_FORM, GRAPH_AUTHORITY_OPTIONS, GRAPH_READ_ONLY_NOTE, GRAPH_REGISTRATION_NOTE, MAIL_CONNECTION_REMOVE_ACTION, REMOVE_GRAPH_CONSEQUENCES,
  TEAMS_PERSONAL_EXPLANATION, connectionErrorWords, isGraphAuthority, isSafeConsentUrl, pollOutcomeWords, teamsOfferedForAuthority, toConsentOutcome, toGraphConnectionView, toGraphConsentRequest,
  validateCategory, validateClientId, type GraphLinkForm,
} from '../../../../core/savesphere/savesphere-mail-connections';
import { WorkDeviceService } from '../../../../core/savesphere/savesphere-work-device.service';
import { employerReminderRequired } from '../../../../core/savesphere/savesphere-work-device';
import { EmployerPolicyReminder } from '../../../../shared/components/employer-policy-reminder/employer-policy-reminder';
import { SaveSphereConnectionState } from './savesphere-connection-state';

interface WatchEdit {
  readonly id: string;
  readonly currentFolderId: string | null;
  readonly currentFolderName: string | null;
  readonly folders: readonly GraphFolder[] | null;
  readonly truncated: boolean;
  readonly folderId: string | null;
  readonly category: string;
  readonly failed: boolean;
}

const NO_FOLDER = '';

/**
 * Settings > SaveSphere > Microsoft mail and Teams (32-SS3, Milestone 908 part B; PD-192) over the Graph connector of Milestone 908 part A. Hub web only: nothing renders where the port has no
 * Graph methods.
 *
 * - **Linking.** You bring your own Azure app registration (client ID) and choose the authority (any Microsoft account, personal only, or work or school only). Every authority but personal needs the
 *   employer-policy reminder to be acknowledged first (the Hub refuses the consent otherwise, and a Work device always shows it); the acknowledgement is sent as `acknowledgedEmployerPolicy: true`.
 *   Consent works like Gmail's: the Hub asks for the password (step-up), the panel offers Microsoft's sign-in as a link that opens a NEW tab, and polls where it stands. Only an https address is offered.
 * - **Watch.** A category can be set at link time; after linking, "Change watch" lists the mailbox's folders (a picker) and takes a category. The Teams self-chat switch works only for a work or school
 *   account linked with the Teams permission; for a personal account it is disabled with a plain explanation.
 * - **Removing (Destructive-Action Contract; `remote-write` and `secret-management`).** Two steps, client-side (the Hub route has no preview): "Remove..." only shows what will happen, only "Remove
 *   connection" in that preview calls the Hub, once. Microsoft has no revoke call, so the panel says to remove the app's access on the Microsoft account page too.
 * - Each state is a word plus a glyph and colour; each error is a fixed sentence by closed code, the administrator refusal in plain words; results go to a polite live region. No token is ever here.
 */
@Component({
  selector: 'app-savesphere-microsoft-panel',
  imports: [SaveSphereConnectionState, EmployerPolicyReminder],
  template: `
    @if (supported) {
      <section data-setting class="flex flex-col gap-2" data-testid="microsoft" aria-labelledby="microsoft-h">
        <h3 id="microsoft-h" class="text-ui-sm font-semibold text-text">Microsoft mail and Teams</h3>
        <p class="text-ui text-text-muted">Watch one Outlook folder or category (and, for a work or school account, your Teams self-chat). {{ readOnlyNote }}</p>
        <p class="text-ui text-text-muted" data-testid="microsoft-registration">{{ registrationNote }}</p>

        @if (loadError()) { <p class="text-ui text-error" role="alert" data-testid="microsoft-load-error">{{ loadError() }}</p> }
        @if (response(); as r) {
          <div class="flex flex-col gap-1 rounded-sm border border-border bg-panel p-2" data-testid="microsoft-client">
            @if (r.redirectUri; as uri) {
              <p class="text-ui text-text-muted">Add this exact address as a redirect URI (platform "Mobile and desktop applications") on your Azure app registration:</p>
              <code class="break-all rounded-sm border border-border bg-bg px-2 py-1 font-mono text-ui text-text" data-testid="microsoft-redirect-uri">{{ uri }}</code>
            } @else {
              <p class="text-ui text-text" data-testid="microsoft-no-origin">This Hub has no public address set, so Microsoft cannot send you back to it. Set the public address in the Hub setup first.</p>
            }
            <p class="text-ui-sm text-text-muted">Checked every {{ r.pollIntervalMinutes }} minutes, or when you press Poll now. Up to {{ r.maxConnections }} accounts.</p>
          </div>
        }

        <ul class="flex flex-col gap-2" aria-label="Linked Microsoft accounts" data-testid="microsoft-list">
          @for (c of views(); track c.view.id) {
            <li class="flex flex-col gap-1 rounded-sm border border-border bg-panel p-2" data-testid="microsoft-row" [attr.data-id]="c.view.id">
              <div class="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <span class="text-ui font-semibold text-text" data-testid="microsoft-account">{{ c.view.account }}</span>
                <span class="text-ui text-text-muted" data-testid="microsoft-kind">{{ c.view.kind }}</span>
                <app-savesphere-connection-state [state]="c.view.state" />
              </div>
              <p class="text-ui text-text-muted" data-testid="microsoft-watch">{{ c.view.watch }}. Last checked {{ c.view.lastChecked }}.</p>
              <p class="text-ui-sm text-text-muted">{{ c.view.authority }}. {{ c.view.counts }}</p>
              @if (c.view.employer; as note) { <p class="text-ui-sm text-text-muted" data-testid="microsoft-employer-note">{{ note }}</p> }
              @if (c.view.error; as problem) {
                <p class="rounded-sm border border-error p-1 text-ui text-error" data-testid="microsoft-row-error" [attr.data-admin-blocked]="c.view.adminBlocked">Problem: {{ problem }}</p>
              }

              <div class="flex flex-col gap-0.5" data-testid="microsoft-teams">
                <label class="flex items-start gap-2 text-ui text-text">
                  <input type="checkbox" class="mt-0.5 accent-accent" data-testid="microsoft-teams-toggle" [checked]="c.view.teams.on" [disabled]="!c.view.teams.canToggle || busy()" (change)="setTeams(c.view.id, $any($event.target).checked)" />
                  <span>Also save my Teams self-chat</span>
                </label>
                @if (c.view.teams.note; as note) { <p class="pl-6 text-ui-sm text-text-muted" data-testid="microsoft-teams-note">{{ note }}</p> }
              </div>

              @if (watch(); as w) {
                @if (w.id === c.view.id) {
                  <form class="flex flex-col gap-2 rounded-sm border border-border bg-bg p-2" data-testid="microsoft-watch-form" (submit)="$event.preventDefault(); saveWatch()">
                    @if (w.folders === null) {
                      <p class="text-ui text-text-muted" data-testid="microsoft-folders-loading">Loading your folders…</p>
                    } @else {
                      <label class="flex flex-col gap-1 text-ui text-text" for="microsoft-watch-folder">Folder
                        <select id="microsoft-watch-folder" class="rounded-sm border border-border bg-bg px-2 py-1 text-text" data-testid="microsoft-folder-select" (change)="setWatchFolder($any($event.target).value)">
                          <option value="" [selected]="w.folderId === null">Any folder (needs a category)</option>
                          @for (f of folderOptions(); track f.id) { <option [value]="f.id" [selected]="f.id === w.folderId">{{ f.name }}</option> }
                        </select>
                      </label>
                      @if (w.truncated) { <p class="text-ui-sm text-text-muted">Only the first folders are listed. A folder not shown here cannot be picked.</p> }
                    }
                    @if (w.failed) { <p class="text-ui text-error" data-testid="microsoft-folders-error">Your folders could not be listed. You can still set a category and save.</p> }
                    <label class="flex flex-col gap-1 text-ui text-text" for="microsoft-watch-category">Category (optional with a folder)
                      <input id="microsoft-watch-category" type="text" class="rounded-sm border border-border bg-bg px-2 py-1 text-text" data-testid="microsoft-category" autocomplete="off" spellcheck="false"
                        [value]="w.category" [attr.aria-invalid]="watchProblem() ? 'true' : null" (input)="setWatchCategory($any($event.target).value)" />
                    </label>
                    @if (watchProblem(); as problem) { <p class="text-ui-sm text-text-muted" data-testid="microsoft-watch-problem">{{ problem }}</p> }
                    <div class="flex flex-wrap gap-2">
                      <button type="submit" class="rounded-sm border border-accent px-2 py-0.5 text-ui text-accent hover:bg-accent/10 disabled:opacity-50" data-testid="microsoft-watch-save" [disabled]="busy() || watchProblem() !== null">Save watch</button>
                      <button type="button" class="rounded-sm border border-border px-2 py-0.5 text-ui text-text hover:bg-panel-elevated" data-testid="microsoft-watch-cancel" (click)="watch.set(null)">Cancel</button>
                    </div>
                  </form>
                }
              }

              <div class="flex flex-wrap gap-2">
                <button type="button" class="rounded-sm border border-border px-2 py-0.5 text-ui text-text hover:bg-panel-elevated disabled:opacity-50" data-testid="microsoft-toggle" [disabled]="busy()" (click)="toggle(c.view.id, !c.view.enabled)">{{ c.view.toggleLabel }}</button>
                <button type="button" class="rounded-sm border border-border px-2 py-0.5 text-ui text-text hover:bg-panel-elevated disabled:opacity-50" data-testid="microsoft-poll" [disabled]="busy() || !c.view.enabled" (click)="poll(c.view.id)">Poll now</button>
                <button type="button" class="rounded-sm border border-border px-2 py-0.5 text-ui text-text hover:bg-panel-elevated disabled:opacity-50" data-testid="microsoft-change-watch" [disabled]="busy()" (click)="openWatch(c.raw)">Change watch</button>
                <button type="button" class="rounded-sm border border-error px-2 py-0.5 text-ui text-error hover:bg-error/10 disabled:opacity-50" data-testid="microsoft-remove" [attr.aria-label]="'Remove ' + c.view.account" [disabled]="busy()" (click)="previewRemove(c.view.id)">Remove…</button>
              </div>
              @if (removing() === c.view.id) {
                <div role="alertdialog" aria-labelledby="microsoft-remove-h" class="flex flex-col gap-2 rounded-sm border border-error bg-bg p-2" data-testid="microsoft-remove-preview">
                  <h4 id="microsoft-remove-h" class="text-ui font-semibold text-text">Remove {{ c.view.account }}?</h4>
                  <p class="text-ui text-text-muted">Nothing has been changed yet. Removing will do the following:</p>
                  <ul class="flex list-disc flex-col gap-0.5 pl-4 text-ui text-text">
                    @for (line of consequences; track line) { <li data-testid="microsoft-remove-line">{{ line }}</li> }
                  </ul>
                  <div class="flex flex-wrap gap-2">
                    <button type="button" class="rounded-sm border border-error px-3 py-1 text-ui font-semibold text-error hover:bg-error/10 disabled:opacity-50" data-testid="microsoft-remove-apply" [disabled]="busy()" (click)="confirmRemove(c.view.id)">Remove connection</button>
                    <button type="button" class="rounded-sm border border-border px-2 py-0.5 text-ui text-text hover:bg-panel-elevated disabled:opacity-50" data-testid="microsoft-remove-cancel" [disabled]="busy()" (click)="removing.set(null)">Keep it</button>
                  </div>
                </div>
              }
            </li>
          }
        </ul>
        @if (loaded() && views().length === 0) { <p class="text-ui text-text-muted" data-testid="microsoft-empty">No Microsoft account is linked yet.</p> }

        <form class="flex flex-col gap-2 rounded-sm border border-border bg-panel p-2" data-testid="microsoft-link-form" aria-labelledby="microsoft-link-h" autocomplete="off" (submit)="$event.preventDefault(); start()">
          <h4 id="microsoft-link-h" class="text-ui font-semibold text-text">Link a Microsoft account</h4>
          <label class="flex flex-col gap-1 text-ui text-text" for="microsoft-client-id">Application (client) ID
            <input id="microsoft-client-id" type="text" class="rounded-sm border border-border bg-bg px-2 py-1 font-mono text-text" data-testid="microsoft-client-id" autocomplete="off" spellcheck="false" autocapitalize="off"
              [value]="form().clientId" [attr.aria-invalid]="clientProblem() ? 'true' : null" (input)="setField('clientId', $any($event.target).value)" />
          </label>
          @if (clientProblem(); as problem) { <p class="text-ui-sm text-text-muted" data-testid="microsoft-client-problem">{{ problem }}</p> }
          <fieldset class="flex flex-col gap-1">
            <legend class="text-ui text-text">Which accounts may sign in</legend>
            @for (o of authorities; track o.value) {
              <label class="flex items-start gap-2 text-ui text-text">
                <input type="radio" name="microsoft-authority" class="mt-0.5 accent-accent" [attr.data-testid]="'microsoft-authority-' + o.value" [value]="o.value" [checked]="form().authority === o.value" (change)="setAuthority(o.value)" />
                <span>{{ o.label }} <span class="text-ui-sm text-text-muted">{{ o.hint }}</span></span>
              </label>
            }
          </fieldset>
          <label class="flex flex-col gap-1 text-ui text-text" for="microsoft-link-category">Category to watch (optional; leave empty to watch your Inbox)
            <input id="microsoft-link-category" type="text" class="rounded-sm border border-border bg-bg px-2 py-1 text-text" data-testid="microsoft-link-category" autocomplete="off" spellcheck="false"
              [value]="form().category" [attr.aria-invalid]="categoryProblem() ? 'true' : null" (input)="setField('category', $any($event.target).value)" />
          </label>
          @if (categoryProblem(); as problem) { <p class="text-ui-sm text-text-muted" data-testid="microsoft-category-problem">{{ problem }}</p> }
          <p class="text-ui-sm text-text-muted">After linking you can pick any other folder with "Change watch".</p>
          <div class="flex flex-col gap-0.5">
            <label class="flex items-start gap-2 text-ui text-text">
              <input type="checkbox" class="mt-0.5 accent-accent" data-testid="microsoft-link-teams" [checked]="form().teams && teamsOffered()" [disabled]="!teamsOffered()" (change)="setField('teams', $any($event.target).checked)" />
              <span>Also save my Teams self-chat</span>
            </label>
            @if (!teamsOffered()) { <p class="pl-6 text-ui-sm text-text-muted" data-testid="microsoft-link-teams-note">{{ teamsExplanation }}</p> }
          </div>
          @if (reminderNeeded()) { <app-employer-policy-reminder feature="graph" [(acknowledged)]="acknowledged" /> }
          <div>
            <button type="submit" class="rounded-sm border border-accent px-3 py-1 text-ui text-accent hover:bg-accent/10 disabled:opacity-50" data-testid="microsoft-link" [disabled]="!canLink()">Link a Microsoft account</button>
          </div>
          @if (response()?.redirectUri === null) { <p class="text-ui-sm text-text-muted">Linking needs the Hub's public address (see above).</p> }
          @if (full()) { <p class="text-ui-sm text-text-muted" data-testid="microsoft-full">The Hub holds at most {{ response()?.maxConnections }} Microsoft accounts. Remove one to link another.</p> }
        </form>

        @if (consent(); as c) {
          <div class="flex flex-col gap-1 rounded-sm border border-accent bg-panel p-2" data-testid="microsoft-consent">
            <p class="text-ui text-text">Continue at Microsoft to approve read-only access. This page keeps checking and will say when it is done.</p>
            <a class="w-fit rounded-sm border border-accent px-3 py-1 text-ui font-semibold text-accent hover:bg-accent/10" data-testid="microsoft-consent-link" [href]="c.url" target="_blank" rel="noopener noreferrer">Continue to Microsoft (opens a new tab)</a>
            <div class="flex flex-wrap gap-2">
              <button type="button" class="rounded-sm border border-border px-2 py-0.5 text-ui text-text hover:bg-panel-elevated disabled:opacity-50" data-testid="microsoft-consent-check" [disabled]="checking()" (click)="checkConsent()">Check now</button>
              <button type="button" class="rounded-sm border border-border px-2 py-0.5 text-ui text-text hover:bg-panel-elevated" data-testid="microsoft-consent-cancel" (click)="cancelConsent()">Stop waiting</button>
            </div>
          </div>
        }

        <div aria-live="polite" role="status" class="flex flex-col gap-1" data-testid="microsoft-status">
          @if (notice()) { <p class="text-ui text-success" data-testid="microsoft-notice">{{ notice() }}</p> }
          @if (error()) { <p class="text-ui text-error" data-testid="microsoft-error">{{ error() }}</p> }
        </div>
      </section>
    }
  `,
})
export class SaveSphereMicrosoftPanel {
  private readonly admin = inject(HUB_ADMIN);
  private readonly work = inject(WorkDeviceService);
  private timer: ReturnType<typeof setInterval> | undefined;

  protected readonly supported = this.admin.listGraphConnections !== undefined && this.admin.startGraphConsent !== undefined;
  protected readonly readOnlyNote = GRAPH_READ_ONLY_NOTE;
  protected readonly registrationNote = GRAPH_REGISTRATION_NOTE;
  protected readonly authorities = GRAPH_AUTHORITY_OPTIONS;
  protected readonly consequences = REMOVE_GRAPH_CONSEQUENCES;
  protected readonly teamsExplanation = TEAMS_PERSONAL_EXPLANATION;
  /** The Destructive-Action Contract tag of removing a connection, for the boundary spec and the gate. */
  protected readonly removeAction = MAIL_CONNECTION_REMOVE_ACTION;

  protected readonly response = signal<GraphConnectionsResponse | null>(null);
  protected readonly loaded = signal(false);
  protected readonly loadError = signal('');
  protected readonly busy = signal(false);
  protected readonly notice = signal('');
  protected readonly error = signal('');
  protected readonly removing = signal<string | null>(null);
  protected readonly watch = signal<WatchEdit | null>(null);
  protected readonly form = signal<GraphLinkForm>(EMPTY_GRAPH_LINK_FORM);
  protected readonly acknowledged = signal(false);
  protected readonly consent = signal<{ readonly pendingId: string; readonly url: string } | null>(null);
  protected readonly checking = signal(false);

  protected readonly views = computed(() => (this.response()?.connections ?? []).map((raw) => ({ raw, view: toGraphConnectionView(raw) })));
  protected readonly full = computed(() => { const r = this.response(); return r !== null && r.connections.length >= r.maxConnections; });
  protected readonly teamsOffered = computed(() => teamsOfferedForAuthority(this.form().authority));
  protected readonly reminderNeeded = computed(() => employerReminderRequired('graph', { workDevice: this.work.enabled(), authority: this.form().authority }));
  protected readonly clientProblem = computed(() => (this.form().clientId.trim() === '' ? null : validateClientId(this.form().clientId)));
  protected readonly categoryProblem = computed(() => validateCategory(this.form().category));
  protected readonly canLink = computed(() => {
    const r = this.response();
    return r !== null && r.redirectUri !== null && !this.full() && this.consent() === null && !this.busy()
      && toGraphConsentRequest(this.form(), this.acknowledged(), this.work.enabled()).ok;
  });
  protected readonly watchProblem = computed(() => {
    const w = this.watch();
    if (w === null) return null;
    const category = validateCategory(w.category);
    if (category !== null) return category;
    return w.folderId === null && w.category.trim() === '' ? 'Choose a folder, or enter a category to watch across all folders.' : null;
  });
  protected readonly folderOptions = computed(() => {
    const w = this.watch();
    if (w === null) return [];
    const listed = w.folders ?? [];
    const options = listed.map((f) => ({ id: f.id, name: f.name }));
    if (w.currentFolderId !== null && !listed.some((f) => f.id === w.currentFolderId)) options.unshift({ id: w.currentFolderId, name: w.currentFolderName ?? (w.currentFolderId === 'inbox' ? 'Inbox' : 'Current folder') });
    return options;
  });

  constructor() {
    inject(DestroyRef).onDestroy(() => this.stopPolling());
    if (this.supported) void this.load();
  }

  protected async load(): Promise<void> {
    try {
      this.response.set(await this.admin.listGraphConnections!());
      this.loadError.set('');
    } catch (e) {
      this.loadError.set(connectionErrorWords(e instanceof HubAdminError ? e.code : '', ''));
    } finally {
      this.loaded.set(true);
    }
  }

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

  protected setField(field: keyof GraphLinkForm, value: string | boolean): void {
    this.form.update((f) => ({ ...f, [field]: value }));
  }

  protected setAuthority(value: string): void {
    if (!isGraphAuthority(value)) return;
    const authority: GraphAuthority = value;
    this.form.update((f) => ({ ...f, authority, teams: teamsOfferedForAuthority(authority) ? f.teams : false }));
  }

  protected toggle(id: string, enabled: boolean): Promise<void> {
    return this.act('Try again.', async () => {
      await this.admin.setGraphEnabled!(id, enabled);
      this.notice.set(enabled ? 'Resumed. The mailbox is checked again every few minutes.' : 'Paused. Nothing is checked until you resume.');
      await this.load();
    });
  }

  protected poll(id: string): Promise<void> {
    return this.act('Try again.', async () => {
      const result = await this.admin.pollGraphConnection!(id);
      const counts = result.counts;
      this.notice.set(`${pollOutcomeWords(result.outcome)}${counts === null ? '' : ` ${counts.captured} saved, ${counts.duplicates} already saved.`}`);
      await this.load();
    });
  }

  protected setTeams(id: string, enabled: boolean): Promise<void> {
    return this.act('Try again.', async () => {
      await this.admin.setGraphTeams!(id, { enabled });
      this.notice.set(enabled ? 'Teams self-chat is on. New messages you send yourself are saved.' : 'Teams self-chat is off.');
      await this.load();
    });
  }

  /** Opens the watch editor and lists the mailbox's folders for the picker. A failed listing leaves the category field usable. */
  protected async openWatch(c: GraphConnection): Promise<void> {
    this.removing.set(null);
    const base = { id: c.id, currentFolderId: c.folderId, currentFolderName: c.folderName, folderId: c.folderId, category: c.category ?? '' };
    this.watch.set({ ...base, folders: null, truncated: false, failed: false });
    try {
      const listed = await this.admin.listGraphFolders!(c.id);
      if (this.watch()?.id === c.id) this.watch.update((w) => (w === null ? w : { ...w, folders: listed.folders, truncated: listed.truncated }));
    } catch {
      if (this.watch()?.id === c.id) this.watch.update((w) => (w === null ? w : { ...w, folders: [], failed: true }));
    }
  }

  protected setWatchFolder(value: string): void {
    this.watch.update((w) => (w === null ? w : { ...w, folderId: value === NO_FOLDER ? null : value }));
  }

  protected setWatchCategory(value: string): void {
    this.watch.update((w) => (w === null ? w : { ...w, category: value }));
  }

  protected saveWatch(): Promise<void> {
    const w = this.watch();
    if (w === null || this.watchProblem() !== null) return Promise.resolve();
    const category = w.category.trim();
    return this.act('Try again.', async () => {
      await this.admin.setGraphWatch!(w.id, { folderId: w.folderId, category: category === '' ? null : category });
      this.watch.set(null);
      this.notice.set('Watch changed. The next check starts from the new folder or category.');
      await this.load();
    });
  }

  /** Step one of removal: only shows what will happen. */
  protected previewRemove(id: string): void {
    this.watch.set(null);
    this.removing.set(id);
  }

  /** Step two: the one call that removes the connection. */
  protected confirmRemove(id: string): Promise<void> {
    if (this.removing() !== id) return Promise.resolve();
    return this.act('Try again.', async () => {
      await this.admin.removeGraphConnection!(id);
      this.removing.set(null);
      this.notice.set('Removed and the stored sign-in is deleted. Microsoft has no revoke call here: remove the app\'s access on your Microsoft account page if you want it gone there too.');
      await this.load();
    });
  }

  protected start(): Promise<void> {
    if (!this.canLink()) return Promise.resolve();
    const built = toGraphConsentRequest(this.form(), this.acknowledged(), this.work.enabled());
    if (!built.ok) {
      this.error.set(built.message);
      return Promise.resolve();
    }
    return this.act('Try again.', async () => {
      const started = await this.admin.startGraphConsent!(built.request);
      if (!isSafeConsentUrl(started.authorizationUrl)) {
        this.error.set('The Hub gave an address that is not a secure sign-in link, so it was not opened.');
        return;
      }
      this.consent.set({ pendingId: started.pendingId, url: started.authorizationUrl });
      this.notice.set('Ready. Continue to Microsoft, approve read-only access, then come back to this page.');
      this.startPolling();
    });
  }

  protected cancelConsent(): void {
    this.stopPolling();
    this.consent.set(null);
    this.notice.set('Stopped waiting. If you already approved at Microsoft, the account appears after a refresh.');
    void this.load();
  }

  protected async checkConsent(): Promise<void> {
    const current = this.consent();
    if (current === null || this.checking() || this.admin.graphConsentStatus === undefined) return;
    this.checking.set(true);
    try {
      const outcome = toConsentOutcome('microsoft', await this.admin.graphConsentStatus(current.pendingId));
      if (outcome.kind === 'waiting') return;
      this.stopPolling();
      this.consent.set(null);
      if (outcome.kind === 'done') {
        this.notice.set('Microsoft account linked. The folder is checked every few minutes.');
        this.acknowledged.set(false);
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
