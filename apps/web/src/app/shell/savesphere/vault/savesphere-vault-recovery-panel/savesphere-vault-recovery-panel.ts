import { Component, ElementRef, Injector, afterNextRender, computed, effect, inject, untracked, viewChild, ViewEncapsulation } from '@angular/core';
import { RECOVERY_SENTENCES, canDismissRecovery } from '../../../../core/savesphere/savesphere-vault';
import { SaveSphereVaultStore } from '../../../../core/savesphere/savesphere-vault.store';
import { StatusGlyph } from '../../../../shared/components/status-glyph/status-glyph';

/**
 * The one-time vault recovery key (PD-175), a full "write this down" panel shown after Create and after Rotate. The key is in the DOM only while the panel is
 * shown (the store's `RecoveryPanel` state is `closed` with no key otherwise, and the `@if` removes the text with it). Copy puts it on the clipboard on click and
 * does not clear it by itself (the owner is saving it); Print prints only this panel (the print rules below hide everything else on the page). Continue stays
 * disabled until "I have saved the recovery key" is ticked, and dismissing drops the key from memory. Lock, sign-out, leaving the page and closing the window
 * drop it too, whether or not it was saved (the vault can then be rotated for a new key). Nothing here is persisted or logged.
 */
@Component({
  selector: 'app-savesphere-vault-recovery-panel',
  imports: [StatusGlyph],
  templateUrl: './savesphere-vault-recovery-panel.html',
  encapsulation: ViewEncapsulation.None,
  styles: `
    @media print {
      body * { visibility: hidden !important; }
      .vault-recovery-print, .vault-recovery-print * { visibility: visible !important; }
      .vault-recovery-print { position: fixed; inset: 0; padding: 2rem; }
      .vault-recovery-noprint { display: none !important; }
    }
  `,
})
export class SaveSphereVaultRecoveryPanel {
  protected readonly store = inject(SaveSphereVaultStore);
  private readonly injector = inject(Injector);
  private readonly heading = viewChild<ElementRef<HTMLElement>>('heading');

  protected readonly panel = this.store.recovery;
  protected readonly sentences = RECOVERY_SENTENCES;
  protected readonly canContinue = computed(() => canDismissRecovery(this.panel()));
  protected readonly title = computed(() => RECOVERY_SENTENCES.title[this.panel().origin ?? 'create']);

  constructor() {
    effect(() => {
      if (this.panel().phase === 'shown') untracked(() => afterNextRender(() => this.heading()?.nativeElement.focus(), { injector: this.injector }));
    });
  }

  protected async copy(): Promise<void> {
    const key = this.panel().key;
    if (key === null) return;
    try {
      await navigator.clipboard.writeText(key);
      this.store.markRecoveryCopied();
    } catch {
      // The browser refused: the owner can still select the key or print it.
    }
  }

  protected print(): void {
    this.store.markRecoveryCopied();
    window.print();
  }

  protected acknowledge(event: Event): void {
    this.store.acknowledgeRecovery((event.target as HTMLInputElement).checked);
  }
}
