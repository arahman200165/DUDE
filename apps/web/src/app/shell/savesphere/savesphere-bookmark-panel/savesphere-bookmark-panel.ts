import { NgTemplateOutlet } from '@angular/common';
import { Component, computed, effect, inject, input, signal, untracked } from '@angular/core';
import {
  BOOKMARK_NEEDS_HUB, REFETCH_HINT, SNAPSHOT_RENDER_CHARS, bookmarkHost, bookmarkImageHref, bookmarkLink, canRequestArchive, describeArchive, describeFetch, describeSnapshotError,
  safeExternalUrl, type StateText,
} from '../../../core/savesphere/savesphere-bookmark';
import { SaveSphereBookmarkStore } from '../../../core/savesphere/savesphere-bookmark.store';
import { parseSnapshotMarkdown } from '../../../core/savesphere/savesphere-snapshot-markdown';
import { formatRelativeTime } from '../../../core/savesphere/savesphere-view-model';
import { StatusGlyph } from '../../../shared/components/status-glyph/status-glyph';
import { SaveSphereNotice } from '../savesphere-notice/savesphere-notice';

const TONE_GLYPH: Readonly<Record<StateText['tone'], 'info' | 'success' | 'warning' | 'error'>> = { neutral: 'info', ok: 'success', warn: 'warning', error: 'error' };

/**
 * A bookmark's own section of the item detail (32-SS3, Milestone 899; PD-182, PD-190, PD-191): the link (an external link with `rel="noopener noreferrer"`, only ever http or https), the site, the
 * icon and preview image (same-origin blob URLs, so the owner cookie authenticates them), the fetch state with Refetch, the description, the saved readable text of the page (drawn from Markdown
 * as plain text nodes, never HTML), and the Archive original control with its state and closed error code sentence. The owner's own notes stay in the editor below it. Everything the Hub or the
 * page supplied is shown only as text. A host without the Hub (`capabilities.inbox` false) shows one "needs the Hub" line and never calls.
 */
@Component({
  selector: 'app-savesphere-bookmark-panel',
  imports: [NgTemplateOutlet, StatusGlyph, SaveSphereNotice],
  providers: [SaveSphereBookmarkStore],
  templateUrl: './savesphere-bookmark-panel.html',
})
export class SaveSphereBookmarkPanel {
  protected readonly store = inject(SaveSphereBookmarkStore);

  readonly itemId = input.required<string>();
  /** A trashed item is read-only: no Refetch and no Archive original. */
  readonly editable = input(true);

  protected readonly needsHub = BOOKMARK_NEEDS_HUB;
  protected readonly refetchHint = REFETCH_HINT;
  protected readonly showAll = signal(false);

  protected readonly link = computed(() => {
    const bookmark = this.store.bookmark();
    return bookmark === null ? null : bookmarkLink(bookmark);
  });
  protected readonly host = computed(() => {
    const bookmark = this.store.bookmark();
    return bookmark === null ? null : bookmarkHost(bookmark);
  });
  /** Whether the captured address is one the page links to (otherwise it is shown as text only). */
  protected readonly linkable = computed(() => {
    const bookmark = this.store.bookmark();
    return bookmark !== null && safeExternalUrl(bookmark.url) !== null;
  });
  protected readonly icon = computed(() => bookmarkImageHref(this.store.bookmark()?.iconSha256 ?? null));
  protected readonly image = computed(() => bookmarkImageHref(this.store.bookmark()?.imageSha256 ?? null));
  protected readonly fetch = computed(() => {
    const bookmark = this.store.bookmark();
    return bookmark === null ? null : { ...describeFetch(bookmark), glyph: TONE_GLYPH[describeFetch(bookmark).tone] };
  });
  protected readonly archive = computed(() => {
    const bookmark = this.store.bookmark();
    return bookmark === null ? null : { ...describeArchive(bookmark), glyph: TONE_GLYPH[describeArchive(bookmark).tone] };
  });
  protected readonly fetchedAt = computed(() => {
    const at = this.store.bookmark()?.fetchedAt;
    return at === null || at === undefined ? null : formatRelativeTime(at, Date.now());
  });
  protected readonly canArchive = computed(() => {
    const bookmark = this.store.bookmark();
    return this.editable() && bookmark !== null && canRequestArchive(bookmark) && !this.store.busy();
  });
  protected readonly archiveOn = computed(() => {
    const state = this.store.bookmark()?.archiveState;
    return state === 'pending' || state === 'done';
  });
  protected readonly snapshotNote = computed(() => describeSnapshotError(this.store.snapshotError()));
  protected readonly snapshotLong = computed(() => (this.store.snapshot()?.markdown.length ?? 0) > SNAPSHOT_RENDER_CHARS);
  protected readonly blocks = computed(() => {
    const snapshot = this.store.snapshot();
    return snapshot === null ? [] : parseSnapshotMarkdown(snapshot.markdown, this.showAll() ? Number.POSITIVE_INFINITY : SNAPSHOT_RENDER_CHARS);
  });
  protected readonly snapshotWhen = computed(() => {
    const at = this.store.snapshot()?.snapshotAt;
    return at === null || at === undefined ? null : formatRelativeTime(at, Date.now());
  });

  constructor() {
    effect(() => {
      const id = this.itemId();
      untracked(() => {
        this.showAll.set(false);
        void this.store.load(id);
      });
    });
  }

  protected reload(): void {
    void this.store.load(this.itemId());
  }
}
