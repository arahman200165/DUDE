import { describe, expect, it } from 'vitest';
import { FIND_LIMITS, FindController, buildPageTextIndex, findInText, foldForSearch, normalizeQuery, spanToItemRanges, type FindState } from './find.js';

const items = [{ str: 'Hello ' }, { str: 'World', hasEOL: true }, { str: 'second line' }, { type: 'beginMarkedContent' }, { str: ' end' }];

describe('page text index (Milestone 977)', () => {
  it('joins items, adds a newline after a line end and skips items without a string', () => {
    const index = buildPageTextIndex(items);
    expect(index.text).toBe('Hello World\nsecond line end');
    expect(index.itemStarts).toEqual([0, 6, 12, 23]);
    expect(index.itemLengths).toEqual([6, 5, 11, 4]);
  });

  it('maps a match back to the item pieces it covers', () => {
    const index = buildPageTextIndex(items);
    expect(spanToItemRanges(index, { start: 3, end: 9 })).toEqual([{ item: 0, start: 3, end: 6 }, { item: 1, start: 0, end: 3 }]);
    // across the newline: the newline itself belongs to no item
    expect(spanToItemRanges(index, { start: 9, end: 15 })).toEqual([{ item: 1, start: 3, end: 5 }, { item: 2, start: 0, end: 3 }]);
    expect(spanToItemRanges(buildPageTextIndex([]), { start: 0, end: 3 })).toEqual([]);
  });
});

describe('findInText', () => {
  it('is case-insensitive by default, treats any whitespace as one space and never overlaps matches', () => {
    expect(findInText('Hello World\nhello  world', 'HELLO world')).toEqual([{ start: 0, end: 11 }]);
    expect(findInText('aaaa', 'aa')).toEqual([{ start: 0, end: 2 }, { start: 2, end: 4 }]);
    expect(findInText('Hello hello', 'hello', { caseSensitive: true })).toEqual([{ start: 6, end: 11 }]);
    expect(findInText('x y', 'x y')).toEqual([{ start: 0, end: 3 }]);
    expect(findInText('abc', '')).toEqual([]);
    expect(findInText('abc', '   ')).toEqual([]);
  });

  it('keeps offsets exact for letters whose lower case is longer, and bounds the matches', () => {
    expect(foldForSearch('İx')).toHaveLength(2);
    expect(findInText('İx İx', 'x')).toEqual([{ start: 1, end: 2 }, { start: 4, end: 5 }]);
    expect(findInText('a'.repeat(50), 'a', { limit: 10 })).toHaveLength(10);
    expect(normalizeQuery('x'.repeat(500))).toHaveLength(FIND_LIMITS.maxQueryChars);
  });
});

describe('FindController', () => {
  const pages = ['alpha beta', 'beta gamma beta', '', 'nothing here', 'BETA'];
  const make = (overrides: Partial<{ texts: string[] }> = {}) => {
    const states: FindState[] = [];
    const texts = overrides.texts ?? pages;
    const controller = new FindController(texts.length, async (i) => texts[i], (s) => states.push(s), async () => undefined);
    return { controller, states };
  };

  it('counts matches across the document, starts at the first match on or after the start page, and wraps next and previous', async () => {
    const { controller } = make();
    const state = await controller.search('beta', { startPage: 1 });
    expect(state).toMatchObject({ count: 4, searching: false, truncated: false, pagesScanned: 5, pageCount: 5 });
    expect(controller.matches.map((m) => [m.pageIndex, m.start])).toEqual([[0, 6], [1, 0], [1, 11], [4, 0]]);
    expect(state.current).toBe(1);
    expect(controller.next()).toMatchObject({ pageIndex: 1, start: 11 });
    expect(controller.next()).toMatchObject({ pageIndex: 4 });
    expect(controller.next()).toMatchObject({ pageIndex: 0 });
    expect(controller.previous()).toMatchObject({ pageIndex: 4 });
    expect(controller.state.current).toBe(3);
  });

  it('falls back to the first match when none is at or after the start page, and reports no matches', async () => {
    const { controller } = make({ texts: ['find me', 'no', 'no'] });
    const state = await controller.search('find', { startPage: 2 });
    expect(state.current).toBe(0);
    expect((await controller.search('absent')).count).toBe(0);
    expect(controller.next()).toBeNull();
    expect((await controller.search('')).query).toBe('');
  });

  it('stops a running scan when a newer search starts and publishes progress per page', async () => {
    const states: FindState[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const controller = new FindController(3, async (i) => { if (i === 1) await gate; return 'word '.repeat(2); }, (s) => states.push(s), async () => undefined);
    const first = controller.search('word');
    const second = controller.search('wor');
    release();
    await Promise.all([first, second]);
    expect(controller.state.query).toBe('wor');
    expect(controller.state.count).toBe(6);
    expect(states.some((s) => s.searching && s.pagesScanned === 1)).toBe(true);
  });

  it('caps the matches and says the count is a lower bound', async () => {
    const { controller } = make({ texts: ['a '.repeat(FIND_LIMITS.maxMatches + 500)] });
    const state = await controller.search('a');
    expect(state.count).toBe(FIND_LIMITS.maxMatches);
    expect(state.truncated).toBe(true);
  });

  it('treats a page whose text cannot be read as empty and clear() forgets everything', async () => {
    const controller = new FindController(2, async (i) => { if (i === 0) throw new Error('x'); return 'ok ok'; }, () => undefined, async () => undefined);
    expect((await controller.search('ok')).count).toBe(2);
    controller.clear();
    expect(controller.state).toMatchObject({ count: 0, current: -1, query: '' });
  });
});
