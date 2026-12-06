import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SaveSphereStore } from './savesphere.store';
import { SAVESPHERE } from './savesphere.token';
import { createFakeSaveSpherePort } from './testing/fake-savesphere-port';

const setup = () => {
  TestBed.resetTestingModule();
  const port = createFakeSaveSpherePort();
  TestBed.configureTestingModule({ providers: [{ provide: SAVESPHERE, useValue: port }] });
  return { port, store: TestBed.inject(SaveSphereStore) };
};

describe('SaveSphereStore.showLibrary (the Home panels and palette entry point)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('on a first visit loads the list, Needs review and facets once with the chosen filters', async () => {
    const { port, store } = setup();
    store.showLibrary({ pinnedOnly: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(port.listItems).toHaveBeenCalledTimes(1);
    expect(port.listItems).toHaveBeenCalledWith(expect.objectContaining({ pinned: true }));
    expect(port.listNeedsReview).toHaveBeenCalledTimes(1);
    expect(port.listTags).toHaveBeenCalledTimes(1);
    // The list page's own first-visit load now finds a loaded store.
    store.ensureListLoaded();
    expect(port.listItems).toHaveBeenCalledTimes(1);
  });

  it('later lays the patch over the default filters, so a stale filter never hides the slice', async () => {
    const { store } = setup();
    store.showLibrary();
    store.setFilters({ tag: 'x', needsReviewOnly: true, type: 'file' });
    store.showLibrary({ view: 'trash' });
    expect(store.filters()).toMatchObject({ view: 'trash', tag: null, needsReviewOnly: false, type: 'any' });
    store.showLibrary();
    expect(store.filters().view).toBe('active');
  });

  it('runs a given search and otherwise drops a leftover one', async () => {
    const { port, store } = setup();
    store.showLibrary({}, 'alpha');
    await vi.advanceTimersByTimeAsync(0);
    expect(store.searchText()).toBe('alpha');
    expect(port.search).toHaveBeenCalledWith('alpha', expect.anything());
    store.showLibrary({ view: 'trash' });
    expect(store.searchText()).toBe('');
    expect(store.searching()).toBe(false);
  });

  it('hands the search-box focus request to the list page once', () => {
    const { store } = setup();
    expect(store.searchFocusRequested()).toBe(false);
    store.requestSearchFocus();
    expect(store.searchFocusRequested()).toBe(true);
    store.clearSearchFocusRequest();
    expect(store.searchFocusRequested()).toBe(false);
  });
});
