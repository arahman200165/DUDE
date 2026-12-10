import { Component, computed, inject, signal } from '@angular/core';
import { MAIL_ALLOWLIST_MAX } from '@dude-devtools/contracts/hub';
import { HubAdminError } from '../../../../core/hub/hub-admin.port';
import { HUB_ADMIN } from '../../../../core/hub/hub-admin.token';
import { describeHubError } from '../../../hub/hub-utils';
import { ALLOWLIST_DOMAIN_NOTE, ALLOWLIST_EMPTY_BANNER, ALLOWLIST_EMPTY_DRAFT_WARNING, ALLOWLIST_FORMAT_MESSAGE, checkAllowlistToAdd, sortAllowlist } from '../../../../core/savesphere/savesphere-mail';

/**
 * Settings > SaveSphere > Mail > Allowed senders (32-SS3, Milestone 907 part B; PD-192). The owner's list of exact addresses (`alice@example.com`) and whole domains (`@example.com`) whose mail the Hub keeps.
 * Hub-served web only. Edits stay local (a draft) until "Save changes", which REPLACES the list on the Hub and needs the password (step-up; the adapter prompts and retries). An EMPTY saved list means no
 * mail is accepted, and the panel says so in a banner rather than leaving the owner to guess why nothing arrives. Entries are lower-cased and checked the way the Hub checks them (no wildcard, at most 200).
 */
@Component({
  selector: 'app-savesphere-mail-allowlist-panel',
  template: `
    @if (supported) {
      <section data-setting class="flex flex-col gap-2" data-testid="mail-allowlist" aria-labelledby="mail-allowlist-h">
        <h3 id="mail-allowlist-h" class="text-ui-sm font-semibold text-text">Allowed senders</h3>
        <p class="text-ui text-text-muted">Only mail from these senders is saved. Add an exact address or a whole domain, up to {{ max }} entries. {{ domainNote }}</p>
        @if (loaded() && saved().length === 0) {
          <p class="rounded-sm border border-warning bg-panel p-2 text-ui text-warning" role="status" data-testid="allowlist-empty-banner">{{ emptyBanner }}</p>
        }
        @if (notice()) { <p class="text-ui text-success" role="status" data-testid="allowlist-notice">{{ notice() }}</p> }
        @if (error()) { <p class="text-ui text-error" role="alert" data-testid="allowlist-error">{{ error() }}</p> }
        @if (loaded() && draft().length === 0 && saved().length > 0) {
          <p class="text-ui text-warning" role="status" data-testid="allowlist-empty-draft">{{ emptyDraftWarning }}</p>
        }
        <ul class="flex flex-col gap-1" aria-label="Allowed senders">
          @for (entry of draft(); track entry) {
            <li class="flex items-center gap-2 rounded-sm border border-border bg-panel px-2 py-1 text-ui" data-testid="allowlist-row">
              <code class="min-w-0 flex-1 break-all font-mono text-ui-sm text-text">{{ entry }}</code>
              <button type="button" class="rounded-sm border border-border px-2 py-0.5 text-ui text-text hover:bg-panel-elevated disabled:opacity-50" data-testid="allowlist-remove"
                [attr.aria-label]="'Remove ' + entry" [disabled]="saving()" (click)="remove(entry)">Remove</button>
            </li>
          }
        </ul>
        <form class="flex flex-col gap-1" data-testid="allowlist-form" (submit)="$event.preventDefault(); add()">
          <label class="flex flex-col gap-1 text-ui text-text" for="mail-allowlist-input">Add a sender or domain
            <input id="mail-allowlist-input" type="text" class="rounded-sm border border-border bg-bg px-2 py-1 font-mono text-text" data-testid="allowlist-input" autocomplete="off" spellcheck="false" autocapitalize="off"
              placeholder="alice@example.com or @example.com" [attr.aria-invalid]="addError() ? 'true' : null" [attr.aria-describedby]="addError() ? 'mail-allowlist-problem' : 'mail-allowlist-help'"
              [value]="input()" (input)="onInput($any($event.target).value)" />
          </label>
          <p id="mail-allowlist-help" class="text-ui-sm text-text-muted">{{ formatHint }}</p>
          @if (addError(); as problem) { <p id="mail-allowlist-problem" class="text-ui-sm text-error" role="alert" data-testid="allowlist-problem">{{ problem }}</p> }
          <div><button type="submit" class="rounded-sm border border-border px-2 py-0.5 text-ui text-text hover:bg-panel-elevated disabled:opacity-50" data-testid="allowlist-add" [disabled]="saving() || input().trim() === ''">Add to list</button></div>
        </form>
        <div class="flex flex-wrap items-center gap-2">
          <button type="button" class="rounded-sm border border-accent px-3 py-1 text-ui text-accent hover:bg-accent/10 disabled:opacity-50" data-testid="allowlist-save" [disabled]="!dirty() || saving()" (click)="save()">{{ saving() ? 'Saving…' : 'Save changes' }}</button>
          <button type="button" class="rounded-sm border border-border px-2 py-0.5 text-ui text-text hover:bg-panel-elevated disabled:opacity-50" data-testid="allowlist-discard" [disabled]="!dirty() || saving()" (click)="discard()">Discard changes</button>
          @if (dirty()) { <span class="text-ui-sm text-text-muted" data-testid="allowlist-dirty">Unsaved changes. Saving asks for your password.</span> }
        </div>
      </section>
    }
  `,
})
export class SaveSphereMailAllowlistPanel {
  private readonly admin = inject(HUB_ADMIN);

  protected readonly supported = this.admin.getMailAllowlist !== undefined;
  protected readonly max = MAIL_ALLOWLIST_MAX;
  protected readonly domainNote = ALLOWLIST_DOMAIN_NOTE;
  protected readonly emptyBanner = ALLOWLIST_EMPTY_BANNER;
  protected readonly emptyDraftWarning = ALLOWLIST_EMPTY_DRAFT_WARNING;
  protected readonly formatHint = ALLOWLIST_FORMAT_MESSAGE;
  protected readonly saved = signal<readonly string[]>([]);
  protected readonly draft = signal<readonly string[]>([]);
  protected readonly loaded = signal(false);
  protected readonly input = signal('');
  protected readonly addError = signal('');
  protected readonly notice = signal('');
  protected readonly error = signal('');
  protected readonly saving = signal(false);
  protected readonly dirty = computed(() => {
    const saved = this.saved();
    const draft = this.draft();
    return saved.length !== draft.length || saved.some((entry, index) => entry !== draft[index]);
  });

  constructor() {
    if (this.supported) void this.load();
  }

  private async load(): Promise<void> {
    try {
      const entries = sortAllowlist((await this.admin.getMailAllowlist?.())?.entries ?? []);
      this.saved.set(entries);
      this.draft.set(entries);
    } catch (e) {
      this.error.set(describeHubError(e).message);
    } finally {
      this.loaded.set(true);
    }
  }

  protected onInput(value: string): void {
    this.input.set(value);
    this.addError.set('');
  }

  protected add(): void {
    const result = checkAllowlistToAdd(this.input(), this.draft());
    if (!result.ok) {
      this.addError.set(result.message);
      return;
    }
    this.draft.set(sortAllowlist(result.entries));
    this.input.set('');
    this.addError.set('');
    this.notice.set('');
  }

  protected remove(entry: string): void {
    this.draft.update((list) => list.filter((candidate) => candidate !== entry));
    this.notice.set('');
  }

  protected discard(): void {
    this.draft.set(this.saved());
    this.addError.set('');
  }

  protected async save(): Promise<void> {
    if (this.saving() || !this.dirty() || this.admin.setMailAllowlist === undefined) return;
    this.saving.set(true);
    this.error.set('');
    this.notice.set('');
    try {
      // Replaces the list on the Hub. The Hub asks for the password (step-up) first; the adapter prompts and retries.
      const response = await this.admin.setMailAllowlist(this.draft());
      const entries = sortAllowlist(response.entries);
      this.saved.set(entries);
      this.draft.set(entries);
      this.notice.set(entries.length === 0 ? 'Saved. The list is empty, so no mail is accepted.' : 'Saved. The list takes effect at once.');
    } catch (e) {
      const code = e instanceof HubAdminError ? e.code : '';
      this.error.set(code === 'step-up-required' ? 'Saving needs your password. Nothing was changed.'
        : code === 'bad-request' || code === 'invalid' ? ALLOWLIST_FORMAT_MESSAGE
          : describeHubError(e).message);
    } finally {
      this.saving.set(false);
    }
  }
}
