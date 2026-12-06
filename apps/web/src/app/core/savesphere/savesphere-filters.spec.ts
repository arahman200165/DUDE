import { describe, expect, it } from 'vitest';
import { DEFAULT_SAVESPHERE_FILTERS, SAVESPHERE_PAGE_SIZE, activeFilterCount, clearedFilters, filtersEqual, toListOptions } from './savesphere-filters';

describe('SaveSphere filters', () => {
  it('lists the library by update time, newest first, hiding archived and trashed items by default', () => {
    expect(toListOptions(DEFAULT_SAVESPHERE_FILTERS)).toEqual({ limit: SAVESPHERE_PAGE_SIZE, sort: 'updated', direction: 'desc' });
  });

  it('maps the archived view and the trash view', () => {
    expect(toListOptions({ ...DEFAULT_SAVESPHERE_FILTERS, view: 'archived' })).toMatchObject({ archived: true, sort: 'updated' });
    expect(toListOptions({ ...DEFAULT_SAVESPHERE_FILTERS, view: 'trash' })).toMatchObject({ trashed: true, archived: 'any', sort: 'trashed' });
  });

  it('maps every filter and the keyset cursor, including descendants for a collection', () => {
    const options = toListOptions({ view: 'active', type: 'file', tag: 'inbox', collectionId: 'c1', pinnedOnly: true, needsReviewOnly: true }, 'cursor-1');
    expect(options).toMatchObject({ type: 'file', tag: 'inbox', collectionId: 'c1', includeDescendants: true, pinned: true, needsReview: true, cursor: 'cursor-1' });
  });

  it('counts the narrowing filters but not the view, and clearing keeps the view', () => {
    const filters = { view: 'trash' as const, type: 'note' as const, tag: 'a', collectionId: null, pinnedOnly: true, needsReviewOnly: false };
    expect(activeFilterCount(filters)).toBe(3);
    expect(activeFilterCount({ ...DEFAULT_SAVESPHERE_FILTERS, view: 'trash' })).toBe(0);
    expect(clearedFilters(filters)).toEqual({ ...DEFAULT_SAVESPHERE_FILTERS, view: 'trash' });
    expect(filtersEqual(clearedFilters(filters), { ...DEFAULT_SAVESPHERE_FILTERS, view: 'trash' })).toBe(true);
  });
});
