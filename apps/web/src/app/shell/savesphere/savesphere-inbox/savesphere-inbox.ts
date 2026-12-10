import { Component, ElementRef, Injector, afterNextRender, computed, inject, signal, viewChild } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import type { SaveSphereInboxEntry, SaveSphereInboxTab } from '@dude-devtools/contracts/hub';
import {
  CHANNEL_LABELS, INBOX_TABS, SNOOZE_CHOICES, badgeLabel, badgeText, moveActive, parseTagList, snoozeUntil,
  type InboxChannelFilter, type InboxTypeFilter, type SnoozeChoice,
} from '../../../core/savesphere/savesphere-inbox';
import { SaveSphereInboxStore } from '../../../core/savesphere/savesphere-inbox.store';
import { SaveSphereStore } from '../../../core/savesphere/savesphere.store';
import { StatusGlyph } from '../../../shared/components/status-glyph/status-glyph';
import { SaveSphereCaptureBox } from '../savesphere-capture-box/savesphere-capture-box';
import { SaveSphereDropZone } from '../savesphere-drop-zone/savesphere-drop-zone';
import { SaveSphereCaptureQueue } from '../savesphere-capture-queue/savesphere-capture-queue';
import { SaveSphereInboxRow } from '../savesphere-inbox-row/savesphere-inbox-row';
import { SaveSphereNotice } from '../savesphere-notice/savesphere-notice';

/**
 * `/savesphere/inbox` -- the SaveSphere inbox (32-SS3, Milestone 899; shell exception #15, `shell/AGENTS.md`; PD-183, PD-185): everything captured and not yet triaged, newest first, with the
 * tabs All, Needs review and Duplicates, a Snoozed filter, type and source filters, "Waiting to upload" (the browser's own capture queue, above the list), a bulk bar (file into a notebook, tag,
 * archive, trash, Done, snooze) and keyboard operation (j and k or the arrows move between rows, Enter opens, x selects, e marks done). Reads and writes only through `SaveSphereInboxStore` and
 * `SaveSphereStore` (collections for "File into"). The result of a bulk action is said once in a polite live region. Hub-live: an unreachable Hub is an error state with Retry.
 */
@Component({
  selector: 'app-savesphere-inbox',
  imports: [RouterLink, StatusGlyph, SaveSphereCaptureBox, SaveSphereDropZone, SaveSphereCaptureQueue, SaveSphereInboxRow, SaveSphereNotice],
  templateUrl: './savesphere-inbox.html',
})
export class SaveSphereInbox {
  protected readonly store = inject(SaveSphereInboxStore);
  protected readonly library = inject(SaveSphereStore);
  private readonly router = inject(Router);
  private readonly injector = inject(Injector);

  protected readonly tabs = INBOX_TABS;
  protected readonly channels = Object.entries(CHANNEL_LABELS);
  protected readonly snoozeChoices = SNOOZE_CHOICES;
  protected readonly badgeText = badgeText;
  protected readonly badgeLabel = badgeLabel;

  /** The row that owns the roving tab stop (an index into the shown rows). */
  private readonly cursor = signal(0);
  protected readonly activeIndex = computed(() => Math.min(this.cursor(), Math.max(this.store.entries().length - 1, 0)));
  protected readonly tagText = signal('');
  private readonly region = viewChild<ElementRef<HTMLElement>>('region');
  private readonly tablist = viewChild<ElementRef<HTMLElement>>('tablist');

  protected readonly selectedCount = computed(() => this.store.selected().size);

  constructor() {
    if (!this.store.available) return;
    void this.store.load();
    void this.store.refreshCount();
    void this.library.loadFacets({ silent: true });
  }

  // ---- Filters -----------------------------------------------------------------------------------------------------------------------------------------

  protected setTab(tab: SaveSphereInboxTab): void {
    this.store.setFilters({ tab });
    this.cursor.set(0);
  }

  protected onTabKeydown(event: KeyboardEvent): void {
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    if (step === 0 && event.key !== 'Home' && event.key !== 'End') return;
    event.preventDefault();
    const index = INBOX_TABS.findIndex((tab) => tab.id === this.store.filters().tab);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? INBOX_TABS.length - 1 : (index + step + INBOX_TABS.length) % INBOX_TABS.length;
    this.setTab((INBOX_TABS[next] as (typeof INBOX_TABS)[number]).id);
    afterNextRender(() => this.tablist()?.nativeElement.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus(), { injector: this.injector });
  }

  protected onType(event: Event): void {
    this.store.setFilters({ type: (event.target as HTMLSelectElement).value as InboxTypeFilter });
  }

  protected onChannel(event: Event): void {
    this.store.setFilters({ channel: (event.target as HTMLSelectElement).value as InboxChannelFilter });
  }

  protected toggleSnoozed(): void {
    this.store.setFilters({ snoozedOnly: !this.store.filters().snoozedOnly });
  }

  protected refresh(): void {
    void this.store.load(true);
    void this.store.refreshCount();
  }

  // ---- Rows --------------------------------------------------------------------------------------------------------------------------------------------

  protected onRowKey(index: number, key: 'next' | 'previous' | 'open'): void {
    const entries = this.store.entries();
    if (key === 'open') {
      const entry = entries[index];
      if (entry !== undefined) void this.router.navigate(['/savesphere', entry.item.id]);
      return;
    }
    const next = moveActive(index, key === 'next' ? 1 : -1, entries.length);
    this.focusRow(next);
  }

  private focusRow(index: number): void {
    if (index < 0) return;
    this.cursor.set(index);
    afterNextRender(() => {
      const id = this.store.entries()[index]?.item.id;
      const row = id === undefined ? null : this.region()?.nativeElement.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(id)}"]`);
      row?.focus();
    }, { injector: this.injector });
  }

  /** After an action takes rows away, focus goes to the row now at the same place (or the list itself), never to the top of the page. */
  private async settle(index: number, work: Promise<boolean>): Promise<void> {
    const before = document.activeElement;
    await work;
    afterNextRender(() => {
      if (before !== null && before.isConnected) return;
      const length = this.store.entries().length;
      if (length === 0) this.region()?.nativeElement.focus();
      else this.focusRow(Math.min(index, length - 1));
    }, { injector: this.injector });
  }

  protected rowAction(index: number, entry: SaveSphereInboxEntry, action: 'done' | 'archive' | 'trash'): Promise<void> {
    return this.settle(index, this.store.triage([entry.item.id], action));
  }

  // ---- Bulk --------------------------------------------------------------------------------------------------------------------------------------------

  private selectedIds(): readonly string[] {
    return this.store.ids().filter((id) => this.store.selected().has(id));
  }

  protected bulk(action: 'done' | 'archive' | 'trash'): Promise<void> {
    return this.settle(this.activeIndex(), this.store.triage(this.selectedIds(), action));
  }

  protected fileInto(event: Event, select: HTMLSelectElement): void {
    event.preventDefault();
    const collectionId = select.value;
    if (collectionId === '') return;
    void this.settle(this.activeIndex(), this.store.triage(this.selectedIds(), 'file', { collectionId })).then(() => (select.value = ''));
  }

  protected addTags(event: Event): void {
    event.preventDefault();
    const tags = parseTagList(this.tagText());
    if (tags.length === 0) return;
    void this.settle(this.activeIndex(), this.store.triage(this.selectedIds(), 'tag', { tags })).then(() => this.tagText.set(''));
  }

  protected onTagInput(event: Event): void {
    this.tagText.set((event.target as HTMLInputElement).value);
  }

  protected snooze(choice: SnoozeChoice['id']): Promise<void> {
    return this.settle(this.activeIndex(), this.store.snooze(this.selectedIds(), snoozeUntil(choice, new Date())));
  }

  protected onSnooze(event: Event): void {
    const select = event.target as HTMLSelectElement;
    const choice = select.value as SnoozeChoice['id'] | '';
    select.value = '';
    if (choice !== '') void this.snooze(choice);
  }

  protected unsnooze(): Promise<void> {
    return this.settle(this.activeIndex(), this.store.snooze(this.selectedIds(), null));
  }

  protected toggleAll(): void {
    if (this.store.allSelected()) this.store.clearSelection();
    else this.store.selectAll();
  }
}
