import { Component, ElementRef, Injector, afterNextRender, computed, inject, signal, viewChild } from '@angular/core';
import { Router } from '@angular/router';
import type { SaveSphereItem } from '@dude/contracts/hub';
import {
  SAVESPHERE_VIEWS, activeFilterCount, type SaveSphereFilters, type SaveSphereTypeFilter, type SaveSphereView,
} from '../../../core/savesphere/savesphere-filters';
import { SaveSphereStore } from '../../../core/savesphere/savesphere.store';
import { Disclosure } from '../../../shared/components/disclosure/disclosure';
import { StatusGlyph } from '../../../shared/components/status-glyph/status-glyph';
import { SaveSphereCollectionsPanel } from '../savesphere-collections-panel/savesphere-collections-panel';
import { SaveSphereItemRow } from '../savesphere-item-row/savesphere-item-row';
import { SaveSphereNotice } from '../savesphere-notice/savesphere-notice';
import { SaveSphereTagsPanel } from '../savesphere-tags-panel/savesphere-tags-panel';

/**
 * `/savesphere` -- the SaveSphere list (shell exception #15, `shell/AGENTS.md`): the library, archived and trash views, the filter bar (type, tag, collection,
 * pinned, needs review), a Notebooks and tags rail (Milestone 872: browse, filter and organize by collection and tag), a Needs review list (PD-160) and keyset "Load more". Reads and writes only through `SaveSphereStore`; the route exists only where
 * the `SAVESPHERE` port is available.
 */
@Component({
  selector: 'app-savesphere-list',
  imports: [Disclosure, StatusGlyph, SaveSphereItemRow, SaveSphereNotice, SaveSphereCollectionsPanel, SaveSphereTagsPanel],
  templateUrl: './savesphere-list.html',
})
export class SaveSphereList {
  protected readonly store = inject(SaveSphereStore);
  private readonly router = inject(Router);
  private readonly injector = inject(Injector);

  protected readonly views = SAVESPHERE_VIEWS;
  protected readonly filterCount = computed(() => activeFilterCount(this.store.filters()));
  protected readonly creating = signal(false);
  /** The Notebooks and tags rail; open by default, collapsible so the list can use the whole width. */
  protected readonly railOpen = signal(true);
  private readonly region = viewChild<ElementRef<HTMLElement>>('region');

  constructor() {
    this.store.ensureListLoaded();
  }

  protected setView(view: SaveSphereView): void {
    this.store.setFilters({ view });
  }

  protected onType(event: Event): void {
    this.store.setFilters({ type: (event.target as HTMLSelectElement).value as SaveSphereTypeFilter });
  }

  protected onTag(event: Event): void {
    const value = (event.target as HTMLSelectElement).value;
    this.store.setFilters({ tag: value === '' ? null : value });
  }

  protected onCollection(event: Event): void {
    const value = (event.target as HTMLSelectElement).value;
    this.store.setFilters({ collectionId: value === '' ? null : value });
  }

  protected toggle(key: 'pinnedOnly' | 'needsReviewOnly'): void {
    this.store.setFilters({ [key]: !this.store.filters()[key] } as Partial<SaveSphereFilters>);
  }

  protected async newNote(): Promise<void> {
    if (this.creating()) return;
    this.creating.set(true);
    try {
      const item = await this.store.createNote();
      if (item !== null) await this.router.navigate(['/savesphere', item.id]);
    } finally {
      this.creating.set(false);
    }
  }

  /** A row that leaves the list takes the focused button with it; focus then moves to the list region instead of falling to the page. */
  protected async act(action: Promise<void>): Promise<void> {
    const before = document.activeElement;
    await action;
    afterNextRender(() => {
      if (before === null || !before.isConnected) this.region()?.nativeElement.focus();
    }, { injector: this.injector });
  }

  protected pin(item: SaveSphereItem): Promise<void> {
    return this.act(this.store.setPinned(item, !item.pinned));
  }

  protected archive(item: SaveSphereItem): Promise<void> {
    return this.act(this.store.setArchived(item, !item.archived));
  }

  protected trash(item: SaveSphereItem): Promise<void> {
    return this.act(this.store.trash(item));
  }

  protected restore(item: SaveSphereItem): Promise<void> {
    return this.act(this.store.restore(item));
  }

  protected resolve(item: SaveSphereItem): Promise<void> {
    return this.act(this.store.resolveReview(item));
  }

  protected isBusy(id: string): boolean {
    return this.store.busyIds().has(id);
  }

  protected readonly trackId = (_: number, item: SaveSphereItem): string => item.id;
}
