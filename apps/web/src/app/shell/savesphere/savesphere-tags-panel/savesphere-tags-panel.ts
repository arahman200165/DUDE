import { Component, Injector, afterNextRender, computed, inject, signal } from '@angular/core';
import type { SaveSphereTag } from '@dude-devtools/contracts/hub';
import { mergePreview, visibleTags, type TagSort } from '../../../core/savesphere/savesphere-tags';
import { SaveSphereStore } from '../../../core/savesphere/savesphere.store';

type TagMode = { readonly kind: 'rename' | 'merge'; readonly id: string };

/**
 * Tags with counts (Milestone 872, shell exception #15): click a tag to filter the list by it (click again to clear), filter and sort the panel, and manage
 * one tag: rename (a name another tag has is a merge, said so) or merge into another tag, which shows "moves up to N items" and asks to confirm before the Hub
 * moves them. Reads and writes only through `SaveSphereStore`; refusals are fixed sentences next to the form.
 */
@Component({
  selector: 'app-savesphere-tags-panel',
  templateUrl: './savesphere-tags-panel.html',
})
export class SaveSphereTagsPanel {
  protected readonly store = inject(SaveSphereStore);
  private readonly injector = inject(Injector);

  protected readonly text = signal('');
  protected readonly sort = signal<TagSort>('count');
  protected readonly managing = signal<string | null>(null);
  protected readonly mode = signal<TagMode | null>(null);
  protected readonly draft = signal('');
  protected readonly targetId = signal('');
  protected readonly error = signal<string | null>(null);

  protected readonly tags = computed(() => visibleTags(this.store.tags(), this.text(), this.sort()));
  protected readonly modeTag = computed(() => {
    const mode = this.mode();
    return mode === null ? null : this.store.tags().find((tag) => tag.id === mode.id) ?? null;
  });
  protected readonly targets = computed(() => this.store.tags().filter((tag) => tag.id !== this.mode()?.id).sort((a, b) => a.name.localeCompare(b.name)));
  protected readonly target = computed(() => this.store.tags().find((tag) => tag.id === this.targetId()) ?? null);
  protected readonly preview = computed(() => {
    const source = this.modeTag();
    const target = this.target();
    return this.mode()?.kind === 'merge' && source !== null && target !== null ? mergePreview(source, target) : '';
  });

  protected isBusy(id: string): boolean {
    return this.store.busyIds().has(`tag:${id}`);
  }

  protected onText(event: Event): void {
    this.text.set((event.target as HTMLInputElement).value);
  }

  protected onSort(event: Event): void {
    this.sort.set((event.target as HTMLSelectElement).value as TagSort);
  }

  protected select(tag: SaveSphereTag): void {
    this.store.selectTag(this.store.filters().tag === tag.name ? null : tag.name);
  }

  protected manage(id: string): void {
    this.managing.set(this.managing() === id ? null : id);
    this.close();
  }

  protected open(kind: 'rename' | 'merge', tag: SaveSphereTag): void {
    this.error.set(null);
    this.mode.set({ kind, id: tag.id });
    this.draft.set(kind === 'rename' ? tag.name : '');
    this.targetId.set('');
    afterNextRender(() => document.getElementById(kind === 'rename' ? 'savesphere-tag-rename' : 'savesphere-tag-merge')?.focus(), { injector: this.injector });
  }

  protected close(): void {
    this.mode.set(null);
    this.error.set(null);
  }

  protected onDraft(event: Event): void {
    this.draft.set((event.target as HTMLInputElement).value);
  }

  protected onTarget(event: Event): void {
    this.targetId.set((event.target as HTMLSelectElement).value);
    this.error.set(null);
  }

  protected async submit(): Promise<void> {
    const mode = this.mode();
    const tag = this.modeTag();
    if (mode === null || tag === null) return;
    let answer: string | null;
    if (mode.kind === 'rename') {
      answer = await this.store.renameTag(tag, this.draft());
    } else {
      const target = this.target();
      if (target === null) return void this.error.set('Pick the tag to merge into.');
      answer = await this.store.mergeTags(tag, target);
    }
    if (answer !== null) return void this.error.set(answer);
    this.close();
    if (mode.kind === 'merge') this.managing.set(null);
    afterNextRender(() => {
      const next = mode.kind === 'merge' ? null : document.getElementById(`savesphere-tag-manage-${mode.id}`);
      (next ?? document.getElementById('savesphere-tags-heading'))?.focus();
    }, { injector: this.injector });
  }
}
