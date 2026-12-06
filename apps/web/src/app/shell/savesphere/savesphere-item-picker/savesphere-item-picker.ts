import { Component, DestroyRef, computed, inject, input, output, signal } from '@angular/core';
import { SaveSphereStore } from '../../../core/savesphere/savesphere.store';
import { mapSaveSphereError } from '../../../core/savesphere/savesphere-errors';
import type { PickerCandidate } from '../../../core/savesphere/savesphere-view-model';

let nextId = 0;
const DEBOUNCE_MS = 200;

type PickerStatus = 'idle' | 'loading' | 'ready' | 'error';

/**
 * An item picker (Milestone 872): a combobox that finds items by title as you type (debounced, through `SaveSphereStore.findItems`: recent items for an empty
 * box, the Hub's search otherwise) and emits the one chosen. Used to author links; the open item is left out. Listbox and option roles with
 * `aria-activedescendant`, arrow keys, Enter and Escape; a failed search says it could not search (never "no results"), and a stale answer is dropped.
 */
@Component({
  selector: 'app-savesphere-item-picker',
  templateUrl: './savesphere-item-picker.html',
})
export class SaveSphereItemPicker {
  private readonly store = inject(SaveSphereStore);

  readonly excludeId = input<string | undefined>(undefined);
  readonly disabled = input(false);
  readonly label = input('Find an item by title');
  readonly picked = output<PickerCandidate>();

  private readonly uid = nextId++;
  protected readonly inputId = `savesphere-item-picker-${this.uid}`;
  protected readonly listId = `savesphere-item-picker-list-${this.uid}`;
  protected readonly query = signal('');
  protected readonly results = signal<readonly PickerCandidate[]>([]);
  protected readonly status = signal<PickerStatus>('idle');
  protected readonly error = signal<string | null>(null);
  protected readonly open = signal(false);
  protected readonly active = signal(-1);
  private request = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  protected readonly showList = computed(() => this.open() && this.status() !== 'idle');
  protected readonly activeId = computed(() => (this.showList() && this.active() >= 0 && this.active() < this.results().length ? `${this.listId}-${this.active()}` : null));

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      clearTimeout(this.timer);
      this.request++;
    });
  }

  protected optionId(index: number): string {
    return `${this.listId}-${index}`;
  }

  protected onFocus(): void {
    this.open.set(true);
    if (this.status() === 'idle') this.search(this.query(), true);
  }

  protected onInput(event: Event): void {
    const value = (event.target as HTMLInputElement).value;
    this.query.set(value);
    this.open.set(true);
    this.search(value, false);
  }

  private search(text: string, immediate: boolean): void {
    clearTimeout(this.timer);
    const mine = ++this.request;
    this.status.set('loading');
    const run = (): void => {
      this.store.findItems(text, this.excludeId()).then(
        (found) => {
          if (mine !== this.request) return;
          this.results.set(found);
          this.status.set('ready');
          this.error.set(null);
          this.active.set(found.length > 0 ? 0 : -1);
        },
        (failure: unknown) => {
          if (mine !== this.request) return;
          this.results.set([]);
          this.status.set('error');
          this.error.set(mapSaveSphereError(failure).message);
          this.active.set(-1);
        },
      );
    };
    if (immediate) run();
    else this.timer = setTimeout(run, DEBOUNCE_MS);
  }

  protected onKeydown(event: KeyboardEvent): void {
    if (event.isComposing) return;
    const count = this.results().length;
    switch (event.key) {
      case 'ArrowDown':
        if (count === 0) return;
        event.preventDefault();
        this.open.set(true);
        this.active.update((i) => (i + 1) % count);
        break;
      case 'ArrowUp':
        if (count === 0) return;
        event.preventDefault();
        this.open.set(true);
        this.active.update((i) => (i <= 0 ? count - 1 : i - 1));
        break;
      case 'Enter': {
        const candidate = this.showList() ? this.results()[this.active()] : undefined;
        if (candidate === undefined) return;
        event.preventDefault();
        this.choose(candidate);
        break;
      }
      case 'Escape':
        if (this.open()) {
          event.preventDefault();
          event.stopPropagation();
          this.open.set(false);
        }
        break;
    }
  }

  protected choose(candidate: PickerCandidate): void {
    this.picked.emit(candidate);
    this.reset();
  }

  protected onBlur(): void {
    this.open.set(false);
  }

  private reset(): void {
    clearTimeout(this.timer);
    this.request++;
    this.query.set('');
    this.results.set([]);
    this.status.set('idle');
    this.open.set(false);
    this.active.set(-1);
    const input = document.getElementById(this.inputId) as HTMLInputElement | null;
    if (input !== null) input.value = '';
  }
}
