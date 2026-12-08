import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BOOKMARK_POLL_MAX, BOOKMARK_POLL_MS, SaveSphereBookmarkStore } from './savesphere-bookmark.store';
import { SAVESPHERE } from './savesphere.token';
import { bookmark, createFakeSaveSpherePort } from './testing/fake-savesphere-port';

const view = (id: string, overrides: Parameters<typeof bookmark>[1] = {}, snapshot: string | null = null, snapshotError: string | null = null) => ({
  bookmark: bookmark(id, overrides),
  snapshot: snapshot === null ? null : { markdown: snapshot, truncated: false, snapshotAt: null, title: null, byline: null, siteName: null },
  snapshotError,
});

const setup = (overrides: Parameters<typeof createFakeSaveSpherePort>[0] = {}) => {
  TestBed.resetTestingModule();
  const port = createFakeSaveSpherePort(overrides);
  TestBed.configureTestingModule({ providers: [{ provide: SAVESPHERE, useValue: port }, SaveSphereBookmarkStore] });
  return { port, store: TestBed.inject(SaveSphereBookmarkStore) };
};

describe('SaveSphereBookmarkStore (Milestone 899)', () => {
  afterEach(() => vi.useRealTimers());

  it('does nothing on a host without the inbox capability', async () => {
    const { port, store } = setup({ capabilities: { history: false, purge: false, markReviewed: false, vault: false, inbox: false } });
    expect(store.available).toBe(false);
    await store.load('a');
    await store.refetch();
    await store.archive();
    expect(port.getBookmark).not.toHaveBeenCalled();
    expect(port.refetchBookmark).not.toHaveBeenCalled();
  });

  it('reads the bookmark and its snapshot, and says a failed read with Retry state', async () => {
    const { port, store } = setup({ getBookmark: vi.fn(async (id: string) => view(id, {}, '# Saved')) });
    await store.load('a');
    expect(store.status()).toBe('loaded');
    expect(store.bookmark()?.itemId).toBe('a');
    expect(store.snapshot()?.markdown).toBe('# Saved');
    vi.mocked(port.getBookmark).mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await store.load('a');
    // A failed quiet re-read keeps the view; a failed first read is an error.
    await store.load('a', true);
    expect(store.status()).toBe('loaded');
    vi.mocked(port.getBookmark).mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await store.load('b');
    expect(store.status()).toBe('error');
    expect(store.error()?.kind).toBe('unreachable');
    expect(store.bookmark()).toBeNull();
  });

  it('keeps asking while a Hub job is pending and stops when it is done', async () => {
    vi.useFakeTimers();
    const getBookmark = vi.fn()
      .mockResolvedValueOnce(view('a', { fetchState: 'pending' }))
      .mockResolvedValueOnce(view('a', { fetchState: 'pending' }))
      .mockResolvedValueOnce(view('a', { fetchState: 'done' }, '# Done'));
    const { store } = setup({ getBookmark });
    await store.load('a');
    expect(getBookmark).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(BOOKMARK_POLL_MS);
    await vi.advanceTimersByTimeAsync(BOOKMARK_POLL_MS);
    expect(getBookmark).toHaveBeenCalledTimes(3);
    expect(store.snapshot()?.markdown).toBe('# Done');
    await vi.advanceTimersByTimeAsync(BOOKMARK_POLL_MS * 5);
    expect(getBookmark).toHaveBeenCalledTimes(3);
  });

  it('gives up polling after the limit', async () => {
    vi.useFakeTimers();
    const getBookmark = vi.fn(async (id: string) => view(id, { fetchState: 'pending' }));
    const { store } = setup({ getBookmark });
    await store.load('a');
    await vi.advanceTimersByTimeAsync(BOOKMARK_POLL_MS * (BOOKMARK_POLL_MAX + 10));
    expect(getBookmark).toHaveBeenCalledTimes(BOOKMARK_POLL_MAX + 1);
  });

  it('stops polling with the panel', async () => {
    vi.useFakeTimers();
    const getBookmark = vi.fn(async (id: string) => view(id, { fetchState: 'pending' }));
    const { store } = setup({ getBookmark });
    await store.load('a');
    TestBed.resetTestingModule();
    await vi.advanceTimersByTimeAsync(BOOKMARK_POLL_MS * 3);
    expect(getBookmark).toHaveBeenCalledTimes(1);
    expect(store).toBeTruthy();
  });

  it('queues a refetch and an archive, shows the new state at once, and polls the job', async () => {
    vi.useFakeTimers();
    const { port, store } = setup({
      getBookmark: vi.fn(async (id: string) => view(id, { fetchState: 'done' })),
      refetchBookmark: vi.fn(async (id: string) => bookmark(id, { fetchState: 'pending' })),
      archiveBookmark: vi.fn(async (id: string) => bookmark(id, { archiveState: 'refused', archiveError: 'needs-yt-dlp' })),
    });
    await store.load('a');
    await store.refetch();
    expect(port.refetchBookmark).toHaveBeenCalledWith('a');
    expect(store.bookmark()?.fetchState).toBe('pending');
    expect(store.notice()).toBe('Refetch queued. The Hub is reading the page again.');
    await vi.advanceTimersByTimeAsync(BOOKMARK_POLL_MS);
    expect(port.getBookmark).toHaveBeenCalledTimes(2);
    expect(store.bookmark()?.fetchState).toBe('done');

    await store.archive();
    expect(port.archiveBookmark).toHaveBeenCalledWith('a');
    expect(store.bookmark()).toMatchObject({ archiveState: 'refused', archiveError: 'needs-yt-dlp' });
    expect(store.busy()).toBe(false);
  });

  it('shows a failed action as a fixed sentence and keeps the bookmark', async () => {
    const { store } = setup({ refetchBookmark: vi.fn(async () => { throw new TypeError('Failed to fetch'); }) });
    await store.load('a');
    await store.refetch();
    expect(store.actionError()?.kind).toBe('unreachable');
    expect(store.bookmark()?.itemId).toBe('a');
    expect(store.busy()).toBe(false);
  });

  it('resets the panel for a different item', async () => {
    const { store } = setup({ getBookmark: vi.fn(async (id: string) => view(id, {}, id === 'a' ? '# A' : null)) });
    await store.load('a');
    expect(store.snapshot()).not.toBeNull();
    await store.load('b');
    expect(store.bookmark()?.itemId).toBe('b');
    expect(store.snapshot()).toBeNull();
  });
});
