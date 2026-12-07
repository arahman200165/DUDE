import { Component, ElementRef, Injector, afterNextRender, computed, effect, inject, untracked, viewChild } from '@angular/core';
import {
  DESTROY_PHRASE, DESTROY_SENTENCES, describeDestroyResult, destroyCountRows, destroyPhraseHint, destroyPhraseMatches,
} from '../../../../core/savesphere/savesphere-vault';
import { SaveSphereVaultStore } from '../../../../core/savesphere/savesphere-vault.store';
import { StatusGlyph } from '../../../../shared/components/status-glyph/status-glyph';

/**
 * Destroy the vault (PD-175; Destructive-Action Contract, consequence class database-write and filesystem-write). Opening it only asks the Hub for a preview
 * (step-up may be asked first); the preview lists what would be deleted. The destroy button is a separate, deliberate action: it needs the preview to be at most
 * 60 seconds old and the phrase typed exactly, and it sends the preview's single-use token once. There is no palette entry, shortcut or auto-trigger for it.
 * Everything is driven by the store (`reduceDestroy`, `beginDestroyApply`); the result and every refusal are announced in the panel's polite live region.
 */
@Component({
  selector: 'app-savesphere-vault-destroy-panel',
  imports: [StatusGlyph],
  templateUrl: './savesphere-vault-destroy-panel.html',
})
export class SaveSphereVaultDestroyPanel {
  protected readonly store = inject(SaveSphereVaultStore);
  private readonly injector = inject(Injector);
  private readonly heading = viewChild<ElementRef<HTMLElement>>('heading');

  protected readonly flow = this.store.destroy;
  protected readonly open = computed(() => this.flow().phase !== 'closed');
  protected readonly rows = computed(() => {
    const counts = this.flow().counts;
    return counts === null ? [] : destroyCountRows(counts);
  });
  protected readonly phraseOk = computed(() => destroyPhraseMatches(this.flow().phrase));
  protected readonly resultText = computed(() => {
    const result = this.flow().result;
    return result === null ? null : describeDestroyResult(result);
  });
  protected readonly sentences = DESTROY_SENTENCES;
  protected readonly phrase = DESTROY_PHRASE;
  protected readonly hint = destroyPhraseHint;

  constructor() {
    effect(() => {
      if (this.open()) untracked(() => afterNextRender(() => this.heading()?.nativeElement.focus(), { injector: this.injector }));
    });
  }

  protected typed(event: Event): void {
    this.store.setDestroyPhrase((event.target as HTMLInputElement).value);
  }
}
