import { describe, expect, it } from 'vitest';
import { HOME_EMPTY_MESSAGES, HOME_LIMIT, HOME_UNAVAILABLE_MESSAGE, HOME_VIEW_ALL, clampHomeLimit, homeSectionView, reviewReason, toHomeRow, type HomeSection } from './savesphere-home';
import { SaveSphereError } from './savesphere.port';
import { item } from './testing/fake-savesphere-port';

const NOW = Date.parse('2026-12-01T10:30:00.000Z');
const loaded = (items: ReturnType<typeof item>[], hasMore = false): HomeSection => ({ status: 'loaded', items, hasMore, error: null });

describe('SaveSphere Home view models', () => {
  it('clamps the per-instance limit to the manifest range', () => {
    expect([clampHomeLimit(0), clampHomeLimit(7.9), clampHomeLimit(500), clampHomeLimit(Number.NaN)]).toEqual([HOME_LIMIT.min, 7, HOME_LIMIT.max, HOME_LIMIT.default]);
  });

  it('says why an item needs review', () => {
    expect(reviewReason(item('a', { conflictOf: 'b', needsReview: true }))).toBe('Conflict copy');
    expect(reviewReason(item('a', { deletedEdit: true, needsReview: true, trashedAt: '2026-12-01T10:00:00.000Z' }))).toBe('Edited after deletion');
    expect(reviewReason(item('a', { needsReview: true }))).toBe('Needs review');
  });

  it('builds a row with text flags, an untitled fallback and no duplicate of the panel\'s own meaning', () => {
    const pinned = item('p', { title: '  ', pinned: true, tags: ['x'] });
    expect(toHomeRow(pinned, 'recent', NOW)).toMatchObject({ id: 'p', title: 'Untitled', typeLabel: 'Note', updated: '30 min ago', flags: ['Pinned'] });
    expect(toHomeRow(pinned, 'pinned', NOW).flags).toEqual([]);
    const review = item('r', { conflictOf: 'b', needsReview: true });
    expect(toHomeRow(review, 'review', NOW).flags).toEqual(['Conflict copy']);
    const deleted = item('d', { deletedEdit: true, needsReview: true, trashedAt: '2026-12-01T10:00:00.000Z' });
    expect(toHomeRow(deleted, 'review', NOW).flags).toEqual(['Edited after deletion', 'In trash']);
  });

  it('is loading only before the first answer, then keeps showing rows while reloading', () => {
    expect(homeSectionView('recent', { status: 'idle', items: [], hasMore: false, error: null }, NOW, 5).state).toBe('loading');
    expect(homeSectionView('recent', { status: 'loading', items: [], hasMore: false, error: null }, NOW, 5).state).toBe('loading');
    const reloading: HomeSection = { status: 'loading', items: [item('a')], hasMore: false, error: null };
    expect(homeSectionView('recent', reloading, NOW, 5).state).toBe('rows');
  });

  it('has honest empty, error and unavailable states with fixed sentences', () => {
    expect(homeSectionView('review', loaded([]), NOW, 5)).toMatchObject({ state: 'empty', message: HOME_EMPTY_MESSAGES.review });
    expect(homeSectionView('recent', { status: 'unavailable', items: [], hasMore: false, error: null }, NOW, 5)).toMatchObject({ state: 'unavailable', message: HOME_UNAVAILABLE_MESSAGE });
    const error = new SaveSphereError('unreachable', 'The Hub did not answer.');
    expect(homeSectionView('recent', { status: 'error', items: [], hasMore: false, error }, NOW, 5)).toMatchObject({ state: 'error', message: 'The Hub did not answer.' });
  });

  it('shows at most the limit and reports there is more', () => {
    const items = ['a', 'b', 'c', 'd'].map((id) => item(id));
    const view = homeSectionView('recent', loaded(items), NOW, 3);
    expect(view.rows.map((r) => r.id)).toEqual(['a', 'b', 'c']);
    expect(view.hasMore).toBe(true);
    expect(homeSectionView('recent', loaded(items.slice(0, 2), true), NOW, 3).hasMore).toBe(true);
    expect(homeSectionView('recent', loaded(items.slice(0, 2)), NOW, 3).hasMore).toBe(false);
  });

  it('links View all to the matching slice', () => {
    expect(HOME_VIEW_ALL.pinned.filters).toEqual({ pinnedOnly: true });
    expect(HOME_VIEW_ALL.recent.filters).toEqual({});
    expect(HOME_VIEW_ALL.review.filters).toEqual({});
  });
});
