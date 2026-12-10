import { Component, computed, inject, signal } from '@angular/core';
import { INGEST_ORIGINS_MAX } from '@dude-devtools/contracts/hub';
import { HubAdminError } from '../../../../core/hub/hub-admin.port';
import { HUB_ADMIN } from '../../../../core/hub/hub-admin.token';
import { describeHubError } from '../../../hub/hub-utils';
import { ORIGIN_FORMAT_MESSAGE, checkOriginToAdd } from '../../../../core/savesphere/savesphere-capture-tokens';

/**
 * Settings > SaveSphere > Extension origins (32-SS3, Milestone 900 part B; PD-189). The owner's allowlist of exact browser-extension origins (`chrome-extension://<id>`, `moz-extension://<uuid>`) that may call
 * the ingest routes with a capture token from an extension page. Hub-served web only. Edits stay local (a draft) until "Save changes", which REPLACES the list on the Hub and needs the password
 * (step-up; the adapter prompts and retries). Nothing here is a wildcard: a value is added only if it is an exact origin of those two shapes, is not already listed and the list stays within 25. The
 * extension itself is Phase 38; this is only the server's allowance.
 */
@Component({
  selector: 'app-savesphere-extension-origins-panel',
  template: `
    @if (supported) {
      <section data-setting class="flex flex-col gap-2" data-testid="extension-origins" aria-labelledby="extension-origins-h">
        <h3 id="extension-origins-h" class="text-ui-sm font-semibold text-text">Extension origins</h3>
        <p class="text-ui text-text-muted">
          A browser extension can send captures to your Hub with a capture token only if its exact origin is on this list. Without an entry the Hub refuses it. Only the two extension origin
          forms are accepted (no web address, path, port or wildcard), and at most {{ max }}.
        </p>
        @if (notice()) { <p class="text-ui text-success" role="status" data-testid="origins-notice">{{ notice() }}</p> }
        @if (error()) { <p class="text-ui text-error" role="alert" data-testid="origins-error">{{ error() }}</p> }
        @if (loaded() && draft().length === 0) { <p class="text-ui text-text-muted" data-testid="origins-empty">No extension is allowed.</p> }
        <ul class="flex flex-col gap-1">
          @for (origin of draft(); track origin) {
            <li class="flex items-center gap-2 rounded-sm border border-border bg-panel px-2 py-1 text-ui" data-testid="origin-row">
              <code class="min-w-0 flex-1 break-all font-mono text-ui-sm text-text">{{ origin }}</code>
              <button type="button" class="rounded-sm border border-border px-2 py-0.5 text-ui text-text hover:bg-panel-elevated disabled:opacity-50" data-testid="origin-remove"
                [attr.aria-label]="'Remove ' + origin" [disabled]="saving()" (click)="remove(origin)">Remove</button>
            </li>
          }
        </ul>
        <form class="flex flex-col gap-1" data-testid="origin-form" (submit)="$event.preventDefault(); add()">
          <label class="flex flex-col gap-1 text-ui text-text" for="extension-origin-input">Add an extension origin
            <input id="extension-origin-input" type="text" class="rounded-sm border border-border bg-bg px-2 py-1 font-mono text-text" data-testid="origin-input" autocomplete="off" spellcheck="false"
              placeholder="chrome-extension://…" [attr.aria-invalid]="addError() ? 'true' : null" [attr.aria-describedby]="addError() ? 'extension-origin-problem' : null"
              [value]="input()" (input)="onInput($any($event.target).value)" />
          </label>
          @if (addError(); as problem) { <p id="extension-origin-problem" class="text-ui-sm text-error" role="alert" data-testid="origin-problem">{{ problem }}</p> }
          <div><button type="submit" class="rounded-sm border border-border px-2 py-0.5 text-ui text-text hover:bg-panel-elevated disabled:opacity-50" data-testid="origin-add" [disabled]="saving() || input().trim() === ''">Add to list</button></div>
        </form>
        <div class="flex flex-wrap items-center gap-2">
          <button type="button" class="rounded-sm border border-accent px-3 py-1 text-ui text-accent hover:bg-accent/10 disabled:opacity-50" data-testid="origins-save" [disabled]="!dirty() || saving()" (click)="save()">{{ saving() ? 'Saving…' : 'Save changes' }}</button>
          <button type="button" class="rounded-sm border border-border px-2 py-0.5 text-ui text-text hover:bg-panel-elevated disabled:opacity-50" data-testid="origins-discard" [disabled]="!dirty() || saving()" (click)="discard()">Discard changes</button>
          @if (dirty()) { <span class="text-ui-sm text-text-muted" data-testid="origins-dirty">Unsaved changes. Saving asks for your password.</span> }
        </div>
      </section>
    }
  `,
})
export class SaveSphereExtensionOriginsPanel {
  private readonly admin = inject(HUB_ADMIN);

  protected readonly supported = this.admin.getIngestOrigins !== undefined;
  protected readonly max = INGEST_ORIGINS_MAX;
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
    return saved.length !== draft.length || saved.some((origin, index) => origin !== draft[index]);
  });

  constructor() {
    if (this.supported) void this.load();
  }

  private async load(): Promise<void> {
    try {
      const origins = (await this.admin.getIngestOrigins?.())?.origins ?? [];
      this.saved.set(origins);
      this.draft.set(origins);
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
    const result = checkOriginToAdd(this.input(), this.draft());
    if (!result.ok) {
      this.addError.set(result.message);
      return;
    }
    this.draft.update((list) => [...list, result.origin]);
    this.input.set('');
    this.addError.set('');
    this.notice.set('');
  }

  protected remove(origin: string): void {
    this.draft.update((list) => list.filter((candidate) => candidate !== origin));
    this.notice.set('');
  }

  protected discard(): void {
    this.draft.set(this.saved());
    this.addError.set('');
  }

  protected async save(): Promise<void> {
    if (this.saving() || !this.dirty() || this.admin.setIngestOrigins === undefined) return;
    this.saving.set(true);
    this.error.set('');
    this.notice.set('');
    try {
      // Replaces the list on the Hub. The Hub asks for the password (step-up) first; the adapter prompts and retries.
      const response = await this.admin.setIngestOrigins(this.draft());
      this.saved.set(response.origins);
      this.draft.set(response.origins);
      this.notice.set('Saved. The list takes effect at once.');
    } catch (e) {
      const code = e instanceof HubAdminError ? e.code : '';
      this.error.set(code === 'step-up-required' ? 'Saving needs your password. Nothing was changed.'
        : code === 'bad-request' || code === 'invalid' ? ORIGIN_FORMAT_MESSAGE
          : describeHubError(e).message);
    } finally {
      this.saving.set(false);
    }
  }
}
