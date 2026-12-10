import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { INGEST_LABEL_MAX, type IngestScope, type IngestTokenCreateResponse, type IngestTokenInfo, type IngestTokenRevokePreview } from '@dude-devtools/contracts/hub';
import { HubAdminError } from '../../../../core/hub/hub-admin.port';
import { HUB_ADMIN } from '../../../../core/hub/hub-admin.token';
import { CopyButton } from '../../../../shared/components/copy-button/copy-button';
import { describeHubError } from '../../../hub/hub-utils';
import {
  BOOKMARKLET_NOTE, CAPTURE_TOKEN_EXPIRY_CHOICES, CAPTURE_TOKEN_SCOPE_OPTIONS, EMPTY_CAPTURE_TOKEN_FORM, TASKER_NOTE, curlExample, powershellExample, scopeLabel, toCreateRequest, toggleScope,
  validateCaptureTokenForm, whenSecretIsShown, type CaptureTokenForm,
} from '../../../../core/savesphere/savesphere-capture-tokens';

type RevokeState =
  | { readonly type: 'idle' }
  | { readonly type: 'preview'; readonly token: IngestTokenInfo; readonly preview: IngestTokenRevokePreview }
  | { readonly type: 'working' };

const formatTime = (iso: string | null): string => {
  if (iso === null) return '';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
};

/**
 * Settings > SaveSphere > Capture tokens (32-SS3, Milestone 900 part B; PD-189). Hub-served web only (the port's ingest methods are absent elsewhere, so nothing renders there). Lists the owner's ingest
 * tokens (name, scope chips, state, last used, expiry), creates one with the capture scopes (`ingest:capture` for text and links, `ingest:upload` for files; the Hub asks for the password: step-up) and
 * shows the secret exactly once, then revokes one.
 *
 * - The secret lives in one signal, is shown with a Copy button and cleared when the owner dismisses it or leaves; it is never written to storage, the address, a log or the examples, which carry the
 *   placeholder only.
 * - "Replace…" is rotation: it pre-fills the form from a token (name and scopes) so the owner makes a successor and then revokes the old one; the old token keeps working until revoked.
 * - Revoking follows the Destructive-Action Contract: Revoke previews first (nothing changes), and only Confirm applies, with the single-use token the preview returned. `secret-management` class.
 */
@Component({
  selector: 'app-savesphere-capture-tokens-panel',
  imports: [CopyButton],
  template: `
    @if (supported) {
      <section data-setting class="flex flex-col gap-2" data-testid="capture-tokens" aria-labelledby="capture-tokens-h">
        <h3 id="capture-tokens-h" class="text-ui-sm font-semibold text-text">Capture tokens</h3>
        <p class="text-ui text-text-muted">
          A capture token lets a script, a phone automation or another program add notes, links and files to your SaveSphere inbox without your password. It can do nothing else: it cannot read
          anything back, open the vault or manage the Hub. Tokens are stored hashed on the Hub, so the secret is shown once when you create it.
        </p>
        @if (notice()) { <p class="text-ui text-success" role="status" data-testid="token-notice">{{ notice() }}</p> }
        @if (error()) { <p class="text-ui text-error" role="alert" data-testid="token-error">{{ error() }}</p> }

        @if (created(); as c) {
          <div class="flex flex-col gap-2 rounded-sm border border-accent bg-panel p-2" role="group" aria-label="New capture token" data-testid="token-secret">
            <p class="text-ui text-text">Token "{{ c.token.label }}" was created. {{ secretNote }}</p>
            <div class="flex flex-wrap items-center gap-2">
              <code class="break-all rounded-sm border border-border bg-bg px-2 py-0.5 font-mono text-ui-sm text-text" data-testid="token-secret-value">{{ c.secret }}</code>
              <app-copy-button [text]="c.secret" label="Copy token" />
            </div>
            <div><button type="button" class="rounded-sm border border-border px-2 py-0.5 text-ui text-text hover:bg-panel-elevated" data-testid="token-secret-dismiss" (click)="dismissSecret()">I have copied it</button></div>
          </div>
        }

        @if (loaded() && tokens().length === 0) {
          <p class="text-ui text-text-muted" data-testid="tokens-empty">No capture token yet.</p>
        }
        <ul class="flex flex-col gap-1">
          @for (t of tokens(); track t.id) {
            <li class="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-sm border border-border bg-panel px-2 py-1 text-ui" data-testid="token-row">
              <div class="flex min-w-0 flex-1 flex-col gap-0.5">
                <span class="text-text">{{ t.label }} <span class="font-mono text-ui-sm text-text-muted">{{ t.prefix }}…</span></span>
                <span class="flex flex-wrap items-center gap-1">
                  @for (s of t.scopes; track s) {
                    <span class="rounded-sm border border-border bg-panel-elevated px-1.5 text-ui-xs text-text" data-testid="token-scope" [attr.title]="s">{{ scopeLabel(s) }}</span>
                  }
                  <span class="text-ui-sm" [class.text-text-muted]="t.state === 'active'" [class.text-warning]="t.state === 'expired'" [class.text-error]="t.state === 'revoked'" data-testid="token-state">{{ t.state }}</span>
                </span>
                <span class="text-ui-sm text-text-muted">
                  Created {{ formatTime(t.createdAt) }} · {{ t.lastUsedAt ? 'last used ' + formatTime(t.lastUsedAt) : 'never used' }} · {{ t.expiresAt ? 'expires ' + formatTime(t.expiresAt) : 'no expiry' }}
                </span>
              </div>
              @if (t.state !== 'revoked') {
                <button type="button" class="rounded-sm border border-border px-2 py-0.5 text-ui text-text hover:bg-panel-elevated disabled:opacity-50" data-testid="token-replace"
                  [attr.aria-label]="'Create a replacement for ' + t.label" [disabled]="revoke().type !== 'idle'" (click)="startReplace(t)">Replace…</button>
                <button type="button" class="rounded-sm border border-error px-2 py-0.5 text-ui text-error hover:bg-error/10 disabled:opacity-50" data-testid="token-revoke"
                  [attr.aria-label]="'Revoke ' + t.label" [disabled]="revoke().type !== 'idle'" (click)="startRevoke(t)">Revoke…</button>
              }
            </li>
          }
        </ul>

        @if (revokePreview(); as state) {
          <div role="alertdialog" aria-label="Confirm revoking a capture token" class="flex flex-col gap-2 rounded-sm border border-error bg-panel p-2" data-testid="token-revoke-confirm">
            <p class="text-ui text-text">Revoke "{{ state.token.label }}"? Anything still using it stops working at once, and it cannot be switched back on. Make a replacement first if something depends on it.</p>
            <div class="flex gap-2">
              <button type="button" class="rounded-sm border border-error px-3 py-1 text-ui font-semibold text-error disabled:opacity-50" data-testid="token-revoke-apply" [disabled]="revoke().type === 'working'" (click)="confirmRevoke()">Revoke token</button>
              <button type="button" class="rounded-sm border border-border px-2 py-0.5 text-ui text-text" data-testid="token-revoke-cancel" (click)="cancelRevoke()">Cancel</button>
            </div>
          </div>
        }

        <form class="flex flex-col gap-2 rounded-sm border border-border bg-panel p-2" data-testid="token-form" aria-labelledby="token-form-h" (submit)="$event.preventDefault(); create()">
          <h4 id="token-form-h" class="text-ui font-semibold text-text">{{ replacing() ? 'Create a replacement token' : 'Create a capture token' }}</h4>
          <label class="flex flex-col gap-1 text-ui text-text" for="capture-token-name">Name
            <input id="capture-token-name" type="text" class="rounded-sm border border-border bg-bg px-2 py-1 text-text" data-testid="token-name" autocomplete="off" [attr.maxlength]="labelMax"
              [value]="form().label" (input)="setLabel($any($event.target).value)" />
          </label>
          <fieldset class="flex flex-col gap-1">
            <legend class="text-ui text-text">Scopes</legend>
            @for (option of scopeOptions; track option.scope) {
              <label class="flex items-start gap-2 text-ui text-text">
                <input type="checkbox" class="mt-0.5 accent-accent" [attr.data-testid]="'token-scope-' + option.scope" [checked]="form().scopes.includes(option.scope)" (change)="setScope(option.scope, $any($event.target).checked)" />
                <span>{{ option.label }} <span class="text-ui-sm text-text-muted">{{ option.hint }}</span></span>
              </label>
            }
          </fieldset>
          <label class="flex flex-col gap-1 text-ui text-text" for="capture-token-expiry">Expires
            <select id="capture-token-expiry" class="w-48 rounded-sm border border-border bg-bg px-2 py-1 text-text" data-testid="token-expiry" (change)="setExpiry($any($event.target).value)">
              @for (choice of expiryChoices; track choice.label) {
                <option [value]="choice.days ?? 'none'" [selected]="choice.days === form().expiresInDays">{{ choice.label }}</option>
              }
            </select>
          </label>
          @if (formProblem(); as problem) { <p class="text-ui-sm text-text-muted" data-testid="token-form-problem">{{ problem }}</p> }
          <div>
            <button type="submit" class="rounded-sm border border-accent px-3 py-1 text-ui text-accent hover:bg-accent/10 disabled:opacity-50" data-testid="token-create"
              [disabled]="formProblem() !== null || creating() || revoke().type !== 'idle'">{{ creating() ? 'Creating…' : 'Create token' }}</button>
          </div>
        </form>

        <div class="flex flex-col gap-2 text-ui text-text-muted" data-testid="token-examples">
          <h4 class="text-ui font-semibold text-text">Use a token</h4>
          <p>Send the token as a bearer credential. These examples carry a placeholder: paste your own token in its place, and never share or commit a real one.</p>
          <div class="flex flex-col gap-1">
            <div class="flex items-center gap-2"><span class="text-text">curl</span><app-copy-button [text]="curl" label="Copy curl" /></div>
            <pre class="overflow-x-auto rounded-sm border border-border bg-bg p-2 font-mono text-ui-sm text-text" data-testid="example-curl">{{ curl }}</pre>
          </div>
          <div class="flex flex-col gap-1">
            <div class="flex items-center gap-2"><span class="text-text">PowerShell</span><app-copy-button [text]="powershell" label="Copy PowerShell" /></div>
            <pre class="overflow-x-auto rounded-sm border border-border bg-bg p-2 font-mono text-ui-sm text-text" data-testid="example-powershell">{{ powershell }}</pre>
          </div>
          <p data-testid="example-tasker">{{ taskerNote }}</p>
          <p data-testid="example-bookmarklet">{{ bookmarkletNote }}</p>
        </div>
      </section>
    }
  `,
})
export class SaveSphereCaptureTokensPanel {
  private readonly admin = inject(HUB_ADMIN);

  /** Absent port methods (desktop, the standalone web build) hide the whole panel. */
  protected readonly supported = this.admin.listIngestTokens !== undefined;
  protected readonly tokens = signal<readonly IngestTokenInfo[]>([]);
  protected readonly loaded = signal(false);
  protected readonly notice = signal('');
  protected readonly error = signal('');
  protected readonly created = signal<IngestTokenCreateResponse | null>(null);
  protected readonly creating = signal(false);
  protected readonly revoke = signal<RevokeState>({ type: 'idle' });
  protected readonly form = signal<CaptureTokenForm>(EMPTY_CAPTURE_TOKEN_FORM);
  protected readonly replacing = signal(false);
  protected readonly formProblem = computed(() => {
    const form = this.form();
    // Nothing is said about an untouched form: the first problem appears once there is a name or a scope was changed.
    return form.label.trim() === '' ? 'Give the token a name so you can tell it apart later.' : validateCaptureTokenForm(form);
  });

  protected readonly scopeOptions = CAPTURE_TOKEN_SCOPE_OPTIONS;
  protected readonly expiryChoices = CAPTURE_TOKEN_EXPIRY_CHOICES;
  protected readonly labelMax = INGEST_LABEL_MAX;
  protected readonly secretNote = whenSecretIsShown();
  protected readonly scopeLabel = scopeLabel;
  protected readonly formatTime = formatTime;
  protected readonly taskerNote = TASKER_NOTE;
  protected readonly bookmarkletNote = BOOKMARKLET_NOTE;
  protected readonly curl = curlExample(globalThis.location?.origin ?? 'https://your-hub.example');
  protected readonly powershell = powershellExample(globalThis.location?.origin ?? 'https://your-hub.example');

  constructor() {
    // The secret is memory only: leaving the section drops it.
    inject(DestroyRef).onDestroy(() => {
      this.created.set(null);
      this.revoke.set({ type: 'idle' });
    });
    if (this.supported) void this.load();
  }

  protected revokePreview(): Extract<RevokeState, { type: 'preview' }> | null {
    const state = this.revoke();
    return state.type === 'preview' ? state : null;
  }

  private async load(): Promise<void> {
    try {
      this.tokens.set((await this.admin.listIngestTokens?.())?.tokens ?? []);
    } catch (e) {
      this.error.set(describeHubError(e).message);
    } finally {
      this.loaded.set(true);
    }
  }

  protected setLabel(value: string): void {
    this.form.update((form) => ({ ...form, label: value }));
  }

  protected setScope(scope: IngestScope, on: boolean): void {
    this.form.update((form) => toggleScope(form, scope, on));
  }

  protected setExpiry(value: string): void {
    const days = value === 'none' ? null : Number(value);
    this.form.update((form) => ({ ...form, expiresInDays: days }));
  }

  /** Rotation: a new token with the same name and capture scopes; the old one keeps working until the owner revokes it. */
  protected startReplace(token: IngestTokenInfo): void {
    const offered = CAPTURE_TOKEN_SCOPE_OPTIONS.map((option) => option.scope).filter((scope) => token.scopes.includes(scope));
    this.form.set({ label: token.label.slice(0, INGEST_LABEL_MAX), scopes: offered, expiresInDays: EMPTY_CAPTURE_TOKEN_FORM.expiresInDays });
    this.replacing.set(true);
    this.notice.set('The form below is filled in from that token. Create the replacement, update whatever uses the old token, then revoke the old one.');
    this.error.set('');
  }

  protected async create(): Promise<void> {
    if (this.creating() || this.formProblem() !== null || this.admin.createIngestToken === undefined) return;
    this.creating.set(true);
    this.error.set('');
    this.notice.set('');
    try {
      // The Hub asks for the password (step-up) before it answers; the adapter prompts and retries.
      const response = await this.admin.createIngestToken(toCreateRequest(this.form()));
      this.created.set(response);
      this.form.set(EMPTY_CAPTURE_TOKEN_FORM);
      this.replacing.set(false);
      await this.load();
    } catch (e) {
      const code = e instanceof HubAdminError ? e.code : '';
      this.error.set(code === 'step-up-required' ? 'Creating a token needs your password.'
        : code === 'conflict' || code === 'limit-exceeded' ? 'There are too many tokens. Revoke one you no longer use first.'
          : describeHubError(e).message);
    } finally {
      this.creating.set(false);
    }
  }

  protected dismissSecret(): void {
    this.created.set(null);
  }

  protected async startRevoke(token: IngestTokenInfo): Promise<void> {
    this.error.set('');
    this.notice.set('');
    try {
      const preview = await this.admin.revokeIngestTokenPreview?.(token.id);
      if (preview !== undefined) this.revoke.set({ type: 'preview', token, preview });
    } catch (e) {
      this.error.set(describeHubError(e).message);
    }
  }

  protected cancelRevoke(): void {
    this.revoke.set({ type: 'idle' });
  }

  protected async confirmRevoke(): Promise<void> {
    const state = this.revoke();
    if (state.type !== 'preview') return;
    this.revoke.set({ type: 'working' });
    try {
      await this.admin.revokeIngestToken?.(state.token.id, state.preview.confirmToken);
      this.notice.set(`Revoked "${state.token.label}".`);
    } catch (e) {
      const code = e instanceof HubAdminError ? e.code : '';
      this.error.set(code === 'forbidden' || code === 'conflict' ? 'The confirmation expired. Review and try again.' : describeHubError(e).message);
    }
    this.revoke.set({ type: 'idle' });
    await this.load();
  }
}
