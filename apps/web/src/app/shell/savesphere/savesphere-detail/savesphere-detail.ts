import { Component, DestroyRef, ElementRef, Injector, afterNextRender, computed, effect, inject, signal, untracked, viewChild } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { map } from 'rxjs';
import type { SaveSphereAttachment } from '@dude/contracts/hub';
import { SaveSphereStore } from '../../../core/savesphere/savesphere.store';
import {
  TYPE_LABELS, formatBytes, formatRelativeTime, itemFlags, saveSphereBlobHref, toBacklinkRow, toOutgoingLinkRow, toggled, withTag, withoutTag, UNTITLED,
} from '../../../core/savesphere/savesphere-view-model';
import { StatusGlyph } from '../../../shared/components/status-glyph/status-glyph';
import { SaveSphereEditor } from '../editor/savesphere-editor';
import { SaveSphereNotice } from '../savesphere-notice/savesphere-notice';
import { SaveSphereStateChip } from '../savesphere-state-chip/savesphere-state-chip';

/** Idle time after the last keystroke before a title edit is sent (it is also sent on blur, Enter and when the page is left). */
const TITLE_DEBOUNCE_MS = 800;

/**
 * `/savesphere/:itemId` -- the detail shell (shell exception #15): editable title (at the revision the Hub last confirmed) with the PD-164 save-state chip, pin,
 * archive and trash, tags, collections, links and backlinks, attachments, and the rich-text body (`SaveSphereEditor`, its own lazy chunk through `@defer`, with its own labelled save-state chip next to the details chip). Reads and writes
 * only through `SaveSphereStore`. A trashed item is read-only until restored.
 */
@Component({
  selector: 'app-savesphere-detail',
  imports: [RouterLink, StatusGlyph, SaveSphereNotice, SaveSphereStateChip, SaveSphereEditor],
  templateUrl: './savesphere-detail.html',
})
export class SaveSphereDetail {
  protected readonly store = inject(SaveSphereStore);
  private readonly route = inject(ActivatedRoute);
  private readonly injector = inject(Injector);

  protected readonly itemId = toSignal(this.route.paramMap.pipe(map((params) => params.get('itemId'))), { initialValue: this.route.snapshot.paramMap.get('itemId') });

  protected readonly titleDraft = signal('');
  protected readonly tagDraft = signal('');
  private readonly heading = viewChild<ElementRef<HTMLElement>>('heading');
  private readonly titleInput = viewChild<ElementRef<HTMLInputElement>>('titleInput');
  private lastItemId: string | null = null;
  private titleTimer: ReturnType<typeof setTimeout> | undefined;

  protected readonly typeLabel = computed(() => {
    const item = this.store.detailItem();
    return item === null ? '' : TYPE_LABELS[item.type];
  });
  protected readonly flags = computed(() => {
    const item = this.store.detailItem();
    return item === null ? [] : itemFlags(item);
  });
  protected readonly created = computed(() => this.when(this.store.detailItem()?.createdAt));
  protected readonly updated = computed(() => this.when(this.store.detailItem()?.updatedAt));
  protected readonly outgoing = computed(() => this.store.links().data.map((link) => ({ link, row: toOutgoingLinkRow(link, this.store.linkTitles()) })));
  protected readonly incoming = computed(() => this.store.backlinks().data.map((backlink) => ({ backlink, row: toBacklinkRow(backlink) })));
  /** Saving is idle: nothing queued or in flight, so trash and restore cannot race an edit. */
  protected readonly settled = computed(() => this.store.saveStatus().state === 'saved-to-hub');

  constructor() {
    effect(() => {
      const id = this.itemId();
      if (id !== null) untracked(() => void this.store.openItem(id));
    });
    effect(() => {
      const item = this.store.detailItem();
      if (item === null) return;
      const sameItem = item.id === this.lastItemId;
      this.lastItemId = item.id;
      // Never overwrite what the owner is typing; adopt the stored title on first load and after a reload.
      if (!sameItem || this.titleInput()?.nativeElement !== document.activeElement) this.titleDraft.set(item.title);
      if (!sameItem) afterNextRender(() => this.heading()?.nativeElement.focus(), { injector: this.injector });
    });
    inject(DestroyRef).onDestroy(() => {
      clearTimeout(this.titleTimer);
      this.commitTitle();
    });
  }

  private when(iso: string | undefined): string {
    return iso === undefined ? '' : formatRelativeTime(iso, Date.now());
  }

  // ---- Title -------------------------------------------------------------------------------------------------------------------------------------------

  protected onTitleInput(event: Event): void {
    this.titleDraft.set((event.target as HTMLInputElement).value);
    clearTimeout(this.titleTimer);
    this.titleTimer = setTimeout(() => this.commitTitle(), TITLE_DEBOUNCE_MS);
  }

  protected commitTitle(): void {
    clearTimeout(this.titleTimer);
    const item = this.store.detailItem();
    if (item === null || !this.store.detailEditable() || this.titleDraft() === item.title) return;
    this.store.editMetadata({ title: this.titleDraft() });
  }

  // ---- Metadata ----------------------------------------------------------------------------------------------------------------------------------------

  protected togglePinned(): void {
    const item = this.store.detailItem();
    if (item !== null) this.store.editMetadata({ pinned: !item.pinned });
  }

  protected toggleArchived(): void {
    const item = this.store.detailItem();
    if (item !== null) this.store.editMetadata({ archived: !item.archived });
  }

  protected onTagInput(event: Event): void {
    this.tagDraft.set((event.target as HTMLInputElement).value);
  }

  protected addTag(): void {
    const item = this.store.detailItem();
    if (item === null) return;
    const next = withTag(item.tags, this.tagDraft());
    this.tagDraft.set('');
    if (next !== null) this.store.editMetadata({ tags: [...next] });
  }

  protected removeTag(tag: string): void {
    const item = this.store.detailItem();
    if (item !== null) this.store.editMetadata({ tags: [...withoutTag(item.tags, tag)] });
  }

  protected onCollection(id: string, event: Event): void {
    const item = this.store.detailItem();
    if (item !== null) this.store.editMetadata({ collectionIds: [...toggled(item.collectionIds, id, (event.target as HTMLInputElement).checked)] });
  }

  protected inCollection(id: string): boolean {
    return this.store.detailItem()?.collectionIds.includes(id) ?? false;
  }

  protected reload(): void {
    const id = this.itemId();
    if (id !== null) void this.store.openItem(id);
  }

  protected resolveReview(): void {
    const item = this.store.detailItem();
    if (item !== null) void this.store.resolveReview(item);
  }

  // ---- Attachments -------------------------------------------------------------------------------------------------------------------------------------

  protected href(attachment: SaveSphereAttachment): string | null {
    return saveSphereBlobHref(attachment.sha256);
  }

  protected size(attachment: SaveSphereAttachment): string {
    return formatBytes(attachment.size);
  }

  protected readonly untitled = UNTITLED;
}
