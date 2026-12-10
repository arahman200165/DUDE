import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import type { SaveSphereBookmark, SaveSphereBookmarkSnapshot } from '@dude-devtools/contracts/hub';
import { isBookmarkBusy } from './savesphere-bookmark';
import { mapSaveSphereError } from './savesphere-errors';
import type { SaveSphereError } from './savesphere.port';
import { SAVESPHERE } from './savesphere.token';
import type { LoadStatus } from './savesphere.store';

/** How often a bookmark with a running Hub job is read again, and how many times (about five minutes) before the page stops asking by itself. */
export const BOOKMARK_POLL_MS = 4000;
export const BOOKMARK_POLL_MAX = 75;

/**
 * One open bookmark's page state (32-SS3, Milestone 899, PD-182, PD-190, PD-191): the URL fields, the readable-text snapshot, and the two owner actions (Refetch, Archive original). Provided by
 * the bookmark panel itself (not the root), so it lives exactly as long as the panel and its poll stops with it. Hub-live: a host without `capabilities.inbox` shows the "needs the Hub" line
 * and never calls. While a Hub job is `pending` the bookmark is re-read quietly every few seconds; the owner's actions answer the new state at once.
 */
@Injectable()
export class SaveSphereBookmarkStore {
  private readonly port = inject(SAVESPHERE);

  readonly available: boolean = this.port.available && this.port.capabilities.inbox;

  private readonly statusState = signal<LoadStatus>('idle');
  private readonly errorState = signal<SaveSphereError | null>(null);
  private readonly bookmarkState = signal<SaveSphereBookmark | null>(null);
  private readonly snapshotState = signal<SaveSphereBookmarkSnapshot | null>(null);
  private readonly snapshotErrorState = signal<string | null>(null);
  private readonly actionState = signal<'refetch' | 'archive' | null>(null);
  private readonly actionErrorState = signal<SaveSphereError | null>(null);
  private readonly noticeState = signal<string | null>(null);
  private itemId: string | null = null;
  private request = 0;
  private polls = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  readonly status = this.statusState.asReadonly();
  readonly error = this.errorState.asReadonly();
  readonly bookmark = this.bookmarkState.asReadonly();
  readonly snapshot = this.snapshotState.asReadonly();
  readonly snapshotError = this.snapshotErrorState.asReadonly();
  readonly action = this.actionState.asReadonly();
  readonly actionError = this.actionErrorState.asReadonly();
  /** A fixed sentence for the live region after an owner action. */
  readonly notice = this.noticeState.asReadonly();
  readonly busy = computed(() => this.actionState() !== null);

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      this.request++;
      clearTimeout(this.timer);
    });
  }

  /** Reads the bookmark of an item (a different item resets the panel). `silent` keeps what is shown while it runs (the poll). */
  async load(itemId: string, silent = false): Promise<void> {
    if (!this.available) return;
    if (itemId !== this.itemId) {
      this.itemId = itemId;
      this.bookmarkState.set(null);
      this.snapshotState.set(null);
      this.snapshotErrorState.set(null);
      this.noticeState.set(null);
      this.actionErrorState.set(null);
      this.polls = 0;
      silent = false;
    }
    const request = ++this.request;
    clearTimeout(this.timer);
    if (!silent) this.statusState.set('loading');
    try {
      const view = await this.port.getBookmark(itemId);
      if (request !== this.request) return;
      this.bookmarkState.set(view.bookmark);
      this.snapshotState.set(view.snapshot);
      this.snapshotErrorState.set(view.snapshotError);
      this.errorState.set(null);
      this.statusState.set('loaded');
      this.schedulePoll(view.bookmark);
    } catch (error) {
      if (request !== this.request) return;
      this.errorState.set(mapSaveSphereError(error));
      // A failed quiet re-read keeps the last good view.
      this.statusState.set(silent && this.bookmarkState() !== null ? 'loaded' : 'error');
    }
  }

  private schedulePoll(bookmark: SaveSphereBookmark): void {
    clearTimeout(this.timer);
    if (!isBookmarkBusy(bookmark) || this.polls >= BOOKMARK_POLL_MAX || this.itemId === null) return;
    const id = this.itemId;
    this.timer = setTimeout(() => {
      this.polls++;
      void this.load(id, true);
    }, BOOKMARK_POLL_MS);
  }

  async refetch(): Promise<void> {
    await this.owner('refetch', (id) => this.port.refetchBookmark(id), 'Refetch queued. The Hub is reading the page again.');
  }

  /** Asks the Hub to save the original. The Hub either queues it or records at once why it cannot (a fixed code the panel words). */
  async archive(): Promise<void> {
    await this.owner('archive', (id) => this.port.archiveBookmark(id), 'Archive original requested.');
  }

  private async owner(kind: 'refetch' | 'archive', call: (id: string) => Promise<SaveSphereBookmark>, done: string): Promise<void> {
    const id = this.itemId;
    if (id === null || this.actionState() !== null || !this.available) return;
    this.actionState.set(kind);
    this.actionErrorState.set(null);
    this.noticeState.set(null);
    try {
      const bookmark = await call(id);
      if (id !== this.itemId) return;
      this.bookmarkState.set(bookmark);
      this.noticeState.set(done);
      this.polls = 0;
      this.schedulePoll(bookmark);
    } catch (error) {
      this.actionErrorState.set(mapSaveSphereError(error));
    } finally {
      this.actionState.set(null);
    }
  }
}
