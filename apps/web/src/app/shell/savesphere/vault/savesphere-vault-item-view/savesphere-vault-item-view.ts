import { Component, computed, inject } from '@angular/core';
import { VAULT_FIELD_SPECS, VAULT_TYPE_LABELS, itemRowText } from '../../../../core/savesphere/savesphere-vault';
import { SaveSphereVaultStore } from '../../../../core/savesphere/savesphere-vault.store';
import { StatusGlyph } from '../../../../shared/components/status-glyph/status-glyph';

const MASK = '••••••••';

/**
 * The open vault item, read-only: every field of its type, with secret fields (password, ID number, a secure note's body) masked by a fixed mask and shown only
 * after "Show", for 30 seconds. "Copy" asks the Hub for that one value on the click and puts it on the clipboard (cleared again after 30 seconds, best effort,
 * announced in a polite live region); the value is never rendered for a copy. Also: Edit, Move to trash or Restore, and the revision list with "Restore this
 * revision" (last writer wins). A trashed item is read-only until restored.
 */
@Component({
  selector: 'app-savesphere-vault-item-view',
  imports: [StatusGlyph],
  templateUrl: './savesphere-vault-item-view.html',
})
export class SaveSphereVaultItemView {
  protected readonly store = inject(SaveSphereVaultStore);
  protected readonly item = this.store.selected;
  protected readonly mask = MASK;

  protected readonly title = computed(() => {
    const item = this.item();
    return item === null ? '' : itemRowText(item);
  });
  protected readonly typeLabel = computed(() => {
    const item = this.item();
    return item === null ? '' : VAULT_TYPE_LABELS[item.type];
  });
  protected readonly specs = computed(() => {
    const item = this.item();
    return item === null ? [] : VAULT_FIELD_SPECS[item.type];
  });
  protected readonly trashed = computed(() => this.item()?.trashedAt != null);

  protected fieldValue(name: string): string {
    return this.item()?.fields[name] ?? '';
  }

  protected formatTime(iso: string): string {
    const at = Date.parse(iso);
    return Number.isNaN(at) ? iso : new Date(at).toLocaleString();
  }
}
