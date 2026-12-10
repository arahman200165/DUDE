import { Component, computed, input, output, signal } from '@angular/core';
import type { SaveSphereTag } from '@dude-devtools/contracts/hub';
import { TAGS_PER_ITEM_MAX, addTagsFromInput, describeSkipped, suggestTags, withoutTag } from '../../../core/savesphere/savesphere-tags';

let nextId = 0;

/**
 * The tag editor of an item (Milestone 872): chips with a remove button each, and a combobox that adds by typing. Identity is `normalizeTagName` (case,
 * Unicode form and a leading `#` do not make a new tag), a comma or Enter ends a tag (a pasted list splits on commas), and existing tags are suggested while typing, most used
 * first. Arrow keys move through the suggestions, Enter adds the highlighted one (or what is typed), Escape closes the list. The limit is 50 per item, said when reached.
 * Stateless about the item: it emits the full wanted tag set and the host saves it.
 */
@Component({
  selector: 'app-savesphere-tag-input',
  templateUrl: './savesphere-tag-input.html',
})
export class SaveSphereTagInput {
  readonly tags = input.required<readonly string[]>();
  /** Every tag the library has (with counts), for the suggestions. */
  readonly known = input<readonly SaveSphereTag[]>([]);
  readonly disabled = input(false);
  readonly tagsChange = output<readonly string[]>();

  private readonly uid = nextId++;
  protected readonly inputId = `savesphere-tag-input-${this.uid}`;
  protected readonly listId = `savesphere-tag-suggestions-${this.uid}`;
  protected readonly draft = signal('');
  protected readonly open = signal(false);
  protected readonly active = signal(-1);
  protected readonly message = signal('');
  protected readonly limit = TAGS_PER_ITEM_MAX;

  protected readonly suggestions = computed(() => suggestTags(this.draft(), this.known(), this.tags()));
  protected readonly showList = computed(() => this.open() && this.suggestions().length > 0);
  protected readonly full = computed(() => this.tags().length >= TAGS_PER_ITEM_MAX);
  protected readonly activeId = computed(() => (this.showList() && this.active() >= 0 ? `${this.listId}-${this.active()}` : null));

  protected optionId(index: number): string {
    return `${this.listId}-${index}`;
  }

  protected onInput(event: Event): void {
    const value = (event.target as HTMLInputElement).value;
    this.message.set('');
    // A comma ends a tag: add what is before it and keep typing after it.
    const comma = value.lastIndexOf(',');
    if (comma >= 0) {
      this.commit(value.slice(0, comma));
      this.draft.set(value.slice(comma + 1));
      (event.target as HTMLInputElement).value = value.slice(comma + 1);
    } else {
      this.draft.set(value);
    }
    this.open.set(true);
    this.active.set(-1);
  }

  protected onKeydown(event: KeyboardEvent): void {
    if (event.isComposing) return;
    const list = this.suggestions();
    switch (event.key) {
      case 'ArrowDown':
        if (list.length === 0) return;
        event.preventDefault();
        this.open.set(true);
        this.active.update((i) => (i + 1) % list.length);
        break;
      case 'ArrowUp':
        if (list.length === 0) return;
        event.preventDefault();
        this.open.set(true);
        this.active.update((i) => (i <= 0 ? list.length - 1 : i - 1));
        break;
      case 'Enter': {
        const picked = this.showList() && this.active() >= 0 ? list[this.active()]?.name : undefined;
        if (picked === undefined && this.draft().trim() === '') return; // let an empty Enter do nothing (and not submit a surrounding form)
        event.preventDefault();
        this.commit(picked ?? this.draft());
        this.draft.set('');
        this.active.set(-1);
        break;
      }
      case 'Escape':
        if (this.open()) {
          event.preventDefault();
          event.stopPropagation();
          this.open.set(false);
          this.active.set(-1);
        }
        break;
    }
  }

  protected pick(name: string): void {
    this.commit(name);
    this.draft.set('');
    this.active.set(-1);
    document.getElementById(this.inputId)?.focus();
  }

  protected onBlur(): void {
    // Leaving the field adds a half-typed tag instead of dropping it silently.
    if (this.draft().trim() !== '') this.commit(this.draft());
    this.draft.set('');
    this.open.set(false);
    this.active.set(-1);
  }

  protected remove(tag: string): void {
    this.message.set(`Removed tag ${tag}.`);
    this.tagsChange.emit(withoutTag(this.tags(), tag));
  }

  private commit(raw: string): void {
    const result = addTagsFromInput(this.tags(), raw);
    const skipped = describeSkipped(result);
    if (result.added.length > 0) {
      this.tagsChange.emit(result.tags);
      this.message.set(`Added tag ${result.added.join(', ')}.`);
    } else if (skipped !== null) {
      this.message.set(skipped);
    }
    if (result.added.length > 0 && skipped !== null) this.message.set(skipped);
    const input = document.getElementById(this.inputId) as HTMLInputElement | null;
    if (input !== null) input.value = '';
  }
}
