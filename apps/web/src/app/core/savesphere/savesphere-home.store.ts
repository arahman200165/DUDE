import { Injectable, inject, signal, type WritableSignal } from '@angular/core';
import { mapSaveSphereError } from './savesphere-errors';
import { EMPTY_HOME_SECTION, clampHomeLimit, type HomeSection, type SaveSphereHomeSectionId } from './savesphere-home';
import { SAVESPHERE } from './savesphere.token';

/**
 * What the SaveSphere Home panels show: three small, read-only slices of the Hub's library (recently edited, pinned, needs review). It reads only through the
 * `SAVESPHERE` port, keeps nothing in browser storage and is independent of `SaveSphereStore` (whose list belongs to the `/savesphere` page and its filters).
 * A section is loaded when its panel mounts (a panel the owner has not placed never calls the Hub) and again on the next mount, so Home is fresh after a
 * visit to the library. A reload keeps showing the previous rows; a newer request supersedes an older one (a changed `limit`, a retry), and a failure is a
 * state with Retry, not an endless spinner.
 */
@Injectable({ providedIn: 'root' })
export class SaveSphereHomeStore {
  private readonly port = inject(SAVESPHERE);
  private readonly sections: Readonly<Record<SaveSphereHomeSectionId, WritableSignal<HomeSection>>> = {
    recent: signal(EMPTY_HOME_SECTION), pinned: signal(EMPTY_HOME_SECTION), review: signal(EMPTY_HOME_SECTION),
  };
  private readonly requests: Record<SaveSphereHomeSectionId, number> = { recent: 0, pinned: 0, review: 0 };

  /** Whether this host has SaveSphere at all (the panels' `showWhen`). */
  get available(): boolean {
    return this.port.available;
  }

  section(id: SaveSphereHomeSectionId) {
    return this.sections[id].asReadonly();
  }

  async load(id: SaveSphereHomeSectionId, limit: number): Promise<void> {
    const state = this.sections[id];
    const request = ++this.requests[id];
    if (!this.port.available) {
      state.set({ ...EMPTY_HOME_SECTION, status: 'unavailable' });
      return;
    }
    state.update((s) => ({ ...s, status: 'loading', error: null }));
    const size = clampHomeLimit(limit);
    try {
      const page = await this.fetch(id, size);
      if (request !== this.requests[id]) return;
      state.set({ status: 'loaded', items: page.items, hasMore: page.nextCursor !== null, error: null });
    } catch (error) {
      if (request !== this.requests[id]) return;
      state.set({ status: 'error', items: [], hasMore: false, error: mapSaveSphereError(error) });
    }
  }

  private fetch(id: SaveSphereHomeSectionId, limit: number) {
    switch (id) {
      case 'recent':
        return this.port.listItems({ sort: 'updated', direction: 'desc', limit });
      case 'pinned':
        return this.port.listItems({ pinned: true, sort: 'updated', direction: 'desc', limit });
      case 'review':
        return this.port.listNeedsReview({ limit });
    }
  }
}
