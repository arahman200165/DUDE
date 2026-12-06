import { Component, computed, input, output } from '@angular/core';
import { RouterLink } from '@angular/router';
import type { SaveSphereItem } from '@dude/contracts/hub';
import { toItemRow } from '../../../core/savesphere/savesphere-view-model';

/**
 * One item in a list: title link, type, relative update time, text flags (pinned, archived, in trash, needs review, conflict copy), tags, and the row's actions.
 * `review` swaps the actions for "Mark reviewed" (the Needs review list, PD-160). Stateless: the page owns the store calls.
 */
@Component({
  selector: 'app-savesphere-item-row',
  imports: [RouterLink],
  templateUrl: './savesphere-item-row.html',
})
export class SaveSphereItemRow {
  readonly item = input.required<SaveSphereItem>();
  readonly busy = input(false);
  readonly review = input(false);

  readonly pin = output<void>();
  readonly archive = output<void>();
  readonly trash = output<void>();
  readonly restore = output<void>();
  readonly resolve = output<void>();

  protected readonly row = computed(() => toItemRow(this.item(), Date.now()));
}
