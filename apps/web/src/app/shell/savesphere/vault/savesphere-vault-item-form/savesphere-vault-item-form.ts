import { Component, DestroyRef, ElementRef, Injector, afterNextRender, computed, inject, signal, viewChild } from '@angular/core';
import {
  VAULT_FIELD_SPECS, VAULT_REVEAL_MS, VAULT_TITLE_MAX_CHARS, VAULT_TYPE_LABELS, draftsEqual, emptyDraft, validateDraft, type VaultDraft, type VaultFieldSpec,
} from '../../../../core/savesphere/savesphere-vault';
import { SaveSphereVaultStore } from '../../../../core/savesphere/savesphere-vault.store';
import { StatusGlyph } from '../../../../shared/components/status-glyph/status-glyph';

/**
 * Create and edit form for one vault item (Secure note: a Markdown or plain-text box; Credential: site, username, password, address, notes; ID record: label,
 * number, dates, notes). The draft is local to this component and goes away with it (the store drops the editor at lock). A password or ID number is a password
 * input, hidden until "Show" is pressed and hidden again after 30 seconds or when the field is left. Saving is last writer wins: the store sends the revision
 * the item was opened at and says when another version was replaced. Nothing is stored in the browser or logged.
 */
@Component({
  selector: 'app-savesphere-vault-item-form',
  imports: [StatusGlyph],
  templateUrl: './savesphere-vault-item-form.html',
})
export class SaveSphereVaultItemForm {
  protected readonly store = inject(SaveSphereVaultStore);
  private readonly injector = inject(Injector);
  private readonly titleInput = viewChild<ElementRef<HTMLInputElement>>('titleInput');

  protected readonly type = (() => {
    const editor = this.store.editor();
    if (editor.mode === 'create') return editor.type;
    return this.store.selected()?.type ?? 'secure-note';
  })();
  protected readonly creating = this.store.editor().mode === 'create';
  private readonly initial: VaultDraft = this.creating ? emptyDraft(this.type) : (this.store.editDraft() ?? emptyDraft(this.type));
  protected readonly draft = signal<VaultDraft>(this.initial);
  protected readonly shown = signal<string | null>(null);
  protected readonly typeLabel = VAULT_TYPE_LABELS[this.type];
  protected readonly specs: readonly VaultFieldSpec[] = VAULT_FIELD_SPECS[this.type];
  protected readonly titleMax = VAULT_TITLE_MAX_CHARS;
  protected readonly problem = computed(() => validateDraft(this.type, this.draft()));
  protected readonly dirty = computed(() => !draftsEqual(this.type, this.draft(), this.initial));
  private hideTimer: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    afterNextRender(() => this.titleInput()?.nativeElement.focus(), { injector: this.injector });
    inject(DestroyRef).onDestroy(() => {
      if (this.hideTimer !== undefined) clearTimeout(this.hideTimer);
    });
  }

  protected setTitle(event: Event): void {
    const title = (event.target as HTMLInputElement).value;
    this.draft.update((draft) => ({ ...draft, title }));
  }

  protected setField(name: string, event: Event): void {
    const value = (event.target as HTMLInputElement | HTMLTextAreaElement).value;
    this.draft.update((draft) => ({ ...draft, fields: { ...draft.fields, [name]: value } }));
  }

  protected value(name: string): string {
    return this.draft().fields[name] ?? '';
  }

  protected toggleShow(name: string): void {
    if (this.hideTimer !== undefined) clearTimeout(this.hideTimer);
    this.hideTimer = undefined;
    if (this.shown() === name) {
      this.shown.set(null);
      return;
    }
    this.shown.set(name);
    this.hideTimer = setTimeout(() => this.shown.set(null), VAULT_REVEAL_MS);
  }

  protected hide(): void {
    if (this.hideTimer !== undefined) clearTimeout(this.hideTimer);
    this.hideTimer = undefined;
    this.shown.set(null);
  }

  protected async submit(event: Event): Promise<void> {
    event.preventDefault();
    if (this.problem() !== null || this.store.busy() !== null) return;
    this.hide();
    await this.store.saveDraft(this.draft());
  }
}
