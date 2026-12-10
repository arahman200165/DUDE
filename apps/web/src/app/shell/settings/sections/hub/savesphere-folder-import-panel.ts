import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { PLATFORM_BRIDGE } from '../../../../core/platform/platform-bridge.adapter';
import {
  FOLDER_REVIEW_TTL_MS, folderErrorWords, folderStagedWords, toFolderReviewView, type FolderReviewView,
} from '../../../../core/savesphere/savesphere-folder-import';

/**
 * Settings > SaveSphere > Import a folder (desktop; 32-SS3, Milestone 913; PD-197 step 1). Shown only where the desktop bridge has `saveSphereImport` and `fs`. READ-ONLY on the folder: the native folder
 * picker (`fs.pickDirectory`, Phase 29) grants one folder; "Review" counts its files in the main process and sends nothing; only "Send to the Hub" in that review (a single-use token, one minute) zips the
 * folder and has the Device Agent upload it with the owner session and stage a `folder-markdown` import run. The run is reviewed and committed on the Hub's web screen (Settings, SaveSphere, Import and
 * export), so a desktop import is never committed silently. The folder name and sample paths are data in their own elements; state is a word with a glyph; results go to a polite live region.
 */
@Component({
  selector: 'app-savesphere-folder-import-panel',
  template: `
    @if (supported) {
      <section data-setting class="flex flex-col gap-2" data-testid="folder-import" aria-labelledby="folder-import-h">
        <h3 id="folder-import-h" class="text-ui-sm font-semibold text-text">Import a folder</h3>
        <p class="text-ui text-text-muted">Bring a folder of Markdown and other files into SaveSphere. DUDE-DevTools only reads the folder; it is never changed, moved or deleted. Folders become collections, and you review what was found on your Hub before anything is imported.</p>
        <div role="status" aria-live="polite" class="text-ui text-text" data-testid="folder-import-live">{{ announce() }}</div>
        @if (error()) { <p class="text-ui text-error" role="alert" data-testid="folder-import-error"><span aria-hidden="true">x </span>{{ error() }}</p> }
        @if (done()) { <p class="text-ui text-success" data-testid="folder-import-done"><span aria-hidden="true">+ </span>{{ done() }}</p> }

        @if (!review()) {
          <div><button type="button" class="rounded-sm border border-accent px-3 py-1 text-ui text-accent hover:bg-accent/10 disabled:opacity-50" data-testid="folder-import-pick" [disabled]="busy()" (click)="pick()">
            {{ busy() ? 'Looking at the folder...' : 'Import a folder...' }}
          </button></div>
        } @else {
          @if (review(); as r) {
            <div class="flex flex-col gap-2 rounded-sm border border-border bg-panel p-2" data-testid="folder-import-review">
              <p class="text-ui text-text">Folder: <code class="break-all font-mono text-ui-sm">{{ r.folderName }}</code></p>
              <p class="text-ui text-text" data-testid="folder-import-summary">{{ r.summary }}</p>
              <p class="text-ui text-text-muted">{{ r.detail }}</p>
              @if (r.skipped) { <p class="text-ui text-text-muted" data-testid="folder-import-skipped">{{ r.skipped }}</p> }
              @if (r.truncated) { <p class="text-ui text-warning" role="status"><span aria-hidden="true">! </span>{{ r.truncated }}</p> }
              <ul class="flex flex-col gap-0.5" aria-label="First files found" data-testid="folder-import-samples">
                @for (path of r.samples; track path) { <li class="break-all font-mono text-ui-sm text-text-muted">{{ path }}</li> }
              </ul>
              <p class="text-ui text-text-muted" data-testid="folder-import-nothing">{{ r.nothingSent }}</p>
              @if (expired()) { <p class="text-ui text-warning" role="status"><span aria-hidden="true">! </span>This review expired. Choose "Review again".</p> }
              <div class="flex flex-wrap gap-2">
                <button type="button" class="rounded-sm border border-accent px-3 py-1 text-ui text-accent hover:bg-accent/10 disabled:opacity-50" data-testid="folder-import-send" [disabled]="!canSend()" (click)="send()">
                  {{ sending() ? 'Sending...' : 'Send to the Hub' }}
                </button>
                <button type="button" class="rounded-sm border border-border px-2 py-0.5 text-ui text-text hover:bg-panel-elevated disabled:opacity-50" data-testid="folder-import-again" [disabled]="sending()" (click)="pick()">{{ expired() ? 'Review again' : 'Choose another folder' }}</button>
                <button type="button" class="rounded-sm border border-border px-2 py-0.5 text-ui text-text hover:bg-panel-elevated disabled:opacity-50" data-testid="folder-import-cancel" [disabled]="sending()" (click)="discard()">Cancel</button>
              </div>
            </div>
          }
        }
      </section>
    }
  `,
})
export class SaveSphereFolderImportPanel {
  private readonly platform = inject(PLATFORM_BRIDGE);

  protected readonly supported = this.platform.get()?.saveSphereImport !== undefined && this.platform.get()?.fs !== undefined;
  protected readonly review = signal<FolderReviewView | null>(null);
  protected readonly busy = signal(false);
  protected readonly sending = signal(false);
  protected readonly expired = signal(false);
  protected readonly announce = signal('');
  protected readonly error = signal('');
  protected readonly done = signal('');
  protected readonly canSend = computed(() => this.review() !== null && !this.sending() && !this.expired() && !this.busy());

  private token: string | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    inject(DestroyRef).onDestroy(() => this.clearTimer());
  }

  private clearTimer(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Step one: the native folder picker, then a count. Sends nothing. */
  protected async pick(): Promise<void> {
    const bridge = this.platform.get();
    if (this.busy() || this.sending() || bridge?.saveSphereImport === undefined || bridge.fs === undefined) return;
    this.busy.set(true);
    this.error.set('');
    this.done.set('');
    try {
      const picked = await bridge.fs.pickDirectory();
      if (picked.canceled) { this.announce.set('No folder was chosen.'); return; }
      const result = await bridge.saveSphereImport.previewFolder(picked.rootPath);
      if (!result.ok) { this.discard(); this.error.set(folderErrorWords(result.error.code)); return; }
      this.token = result.result.token;
      this.expired.set(false);
      this.review.set(toFolderReviewView(result.result));
      this.clearTimer();
      this.timer = setTimeout(() => { this.expired.set(true); this.announce.set('The review expired. Review the folder again.'); }, FOLDER_REVIEW_TTL_MS);
      this.announce.set('Review the folder below. Nothing has been sent yet.');
    } catch {
      this.discard();
      this.error.set(folderErrorWords('unavailable'));
    } finally {
      this.busy.set(false);
    }
  }

  protected discard(): void {
    this.review.set(null);
    this.token = null;
    this.expired.set(false);
    this.clearTimer();
  }

  /** Step two: the one call that zips and uploads. The token is spent either way; the guard is set before the await, so a double click is one call. */
  protected async send(): Promise<void> {
    const bridge = this.platform.get()?.saveSphereImport;
    const token = this.token;
    if (bridge === undefined || token === null || !this.canSend()) return;
    this.sending.set(true);
    this.token = null;
    this.error.set('');
    this.announce.set('Building the archive and sending it to the Hub. This can take a while for a large folder.');
    try {
      const result = await bridge.startFolder(token);
      this.discard();
      if (result.ok) {
        this.done.set(folderStagedWords(result.result));
        this.announce.set('The folder was sent. Review it on your Hub before importing.');
      } else {
        this.error.set(folderErrorWords(result.error.code));
      }
    } catch {
      this.discard();
      this.error.set(folderErrorWords('unavailable'));
    } finally {
      this.sending.set(false);
    }
  }
}
