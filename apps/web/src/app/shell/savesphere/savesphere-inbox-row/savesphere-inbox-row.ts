import { Component, computed, input, output } from '@angular/core';
import { RouterLink } from '@angular/router';
import type { SaveSphereInboxEntry } from '@dude-devtools/contracts/hub';
import { DUPLICATE_BADGE, toInboxRow } from '../../../core/savesphere/savesphere-inbox';

/**
 * One inbox row (32-SS3, Milestone 899, PD-183, PD-185): a checkbox, the title link, the type, the source channel badge, the "Duplicate of an existing item" badge, why it needs review, when it was
 * captured, and Done, Archive and Trash. Stateless: the page owns the store calls and the roving focus. The row itself is the keyboard target (j and k move, Enter opens, x selects, e marks done;
 * the page handles the keys that move between rows and this row reports the rest through its outputs). Every cue is text, never color alone.
 */
@Component({
  selector: 'app-savesphere-inbox-row',
  imports: [RouterLink],
  templateUrl: './savesphere-inbox-row.html',
  host: { class: 'block' },
})
export class SaveSphereInboxRow {
  readonly entry = input.required<SaveSphereInboxEntry>();
  readonly selected = input(false);
  /** The row that owns the roving tab stop. */
  readonly active = input(false);
  readonly busy = input(false);

  readonly toggle = output<void>();
  readonly done = output<void>();
  readonly archive = output<void>();
  readonly trash = output<void>();
  /** A key the page handles because it moves between rows or opens one: `next`, `previous`, `open`. */
  readonly navigate = output<'next' | 'previous' | 'open'>();

  protected readonly row = computed(() => toInboxRow(this.entry(), Date.now()));
  protected readonly duplicateBadge = DUPLICATE_BADGE;

  protected onKeydown(event: KeyboardEvent): void {
    // Only when the row itself has focus: a key typed in a button or the link keeps its own meaning.
    if (event.target !== event.currentTarget || event.ctrlKey || event.metaKey || event.altKey) return;
    switch (event.key) {
      case 'j':
      case 'ArrowDown':
        event.preventDefault();
        this.navigate.emit('next');
        break;
      case 'k':
      case 'ArrowUp':
        event.preventDefault();
        this.navigate.emit('previous');
        break;
      case 'Enter':
        event.preventDefault();
        this.navigate.emit('open');
        break;
      case 'x':
        event.preventDefault();
        this.toggle.emit();
        break;
      case 'e':
        event.preventDefault();
        if (!this.busy()) this.done.emit();
        break;
    }
  }
}
