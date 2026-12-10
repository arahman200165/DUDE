import { describe, expect, it } from 'vitest';
import type { SaveSphereTag } from '@dude-devtools/contracts/hub';
import {
  TAGS_PER_ITEM_MAX, addTagsFromInput, checkTagRename, describeSkipped, mergeOutcome, mergePreview, suggestTags, visibleTags, withoutTag,
} from './savesphere-tags';

const tag = (id: string, name: string, itemCount: number): SaveSphereTag => ({ id, name, itemCount, createdAt: 'x' });
const ALL = [tag('1', 'reading list', 4), tag('2', 'read-later', 9), tag('3', 'work', 2), tag('4', 'thread', 1)];

describe('addTagsFromInput', () => {
  it('normalizes, treats case as the same tag, and splits on commas', () => {
    expect(addTagsFromInput(['a'], ' #Reading   List , B,, a ')).toMatchObject({ tags: ['a', 'reading list', 'b'], added: ['reading list', 'b'], skipped: [{ text: 'a', reason: 'duplicate' }] });
    expect(addTagsFromInput(['café'], 'CAFÉ').skipped).toEqual([{ text: 'café', reason: 'duplicate' }]); // NFC
    expect(addTagsFromInput([], '   ')).toEqual({ tags: [], added: [], skipped: [] });
  });

  it('reports an unusable name and stops at 50 tags', () => {
    expect(addTagsFromInput([], 'x'.repeat(65)).skipped).toEqual([{ text: 'x'.repeat(65), reason: 'invalid' }]);
    expect(addTagsFromInput([], '#').skipped).toEqual([{ text: '#', reason: 'invalid' }]);
    const full = Array.from({ length: TAGS_PER_ITEM_MAX }, (_, i) => `t${i}`);
    const over = addTagsFromInput(full, 'one more');
    expect(over.tags).toHaveLength(TAGS_PER_ITEM_MAX);
    expect(over.skipped).toEqual([{ text: 'one more', reason: 'limit' }]);
    expect(describeSkipped(over)).toContain('at most 50');
    expect(describeSkipped(addTagsFromInput(['a'], 'A'))).toBe('That tag is already on this item.');
    expect(describeSkipped(addTagsFromInput([], 'ok'))).toBeNull();
    expect(describeSkipped(addTagsFromInput([], 'x'.repeat(70)))).toContain('not a usable tag');
  });

  it('removes a tag', () => {
    expect(withoutTag(['a', 'b'], 'a')).toEqual(['b']);
  });
});

describe('suggestTags', () => {
  it('ranks prefix matches first, then by use, and leaves out what the item already has', () => {
    expect(suggestTags('rea', ALL, []).map((t) => t.name)).toEqual(['read-later', 'reading list', 'thread']);
    expect(suggestTags('READ', ALL, ['read-later']).map((t) => t.name)).toEqual(['reading list', 'thread']);
    expect(suggestTags('', ALL, [], 2).map((t) => t.name)).toEqual(['read-later', 'reading list']);
    expect(suggestTags('zzz', ALL, [])).toEqual([]);
  });

  it('suggests for the last comma-separated piece', () => {
    expect(suggestTags('x, wor', ALL, []).map((t) => t.name)).toEqual(['work']);
  });
});

describe('visibleTags', () => {
  it('filters by text and sorts by name or count', () => {
    expect(visibleTags(ALL, '', 'name').map((t) => t.name)).toEqual(['read-later', 'reading list', 'thread', 'work']);
    expect(visibleTags(ALL, '', 'count').map((t) => t.name)).toEqual(['read-later', 'reading list', 'work', 'thread']);
    expect(visibleTags(ALL, '#READ', 'name').map((t) => t.name)).toEqual(['read-later', 'reading list', 'thread']);
  });
});

describe('checkTagRename', () => {
  it('accepts a new normalized name and refuses an empty, unchanged or taken one', () => {
    const work = ALL[2]!;
    expect(checkTagRename(ALL, work, ' #Job ')).toEqual({ ok: true, name: 'job' });
    expect(checkTagRename(ALL, work, '  ')).toMatchObject({ ok: false });
    expect(checkTagRename(ALL, work, 'a,b')).toMatchObject({ ok: false });
    expect(checkTagRename(ALL, work, 'WORK')).toEqual({ ok: false, message: 'That is already its name.' });
    expect(checkTagRename(ALL, work, 'Thread')).toMatchObject({ ok: false, message: expect.stringContaining('Merge them instead') });
  });
});

describe('merge wording', () => {
  it('previews the number of items that move before the confirm and reports the real one after', () => {
    const [a, b] = [tag('1', 'old', 3), tag('2', 'new', 5)];
    expect(mergePreview(a!, b!)).toContain('moves up to 3 items from #old to #new');
    expect(mergePreview(tag('1', 'old', 1), b!)).toContain('up to 1 item from');
    expect(mergePreview(a!, b!)).toContain('trash move too');
    expect(mergeOutcome(a!, b!, 2)).toBe('Merged #old into #new: 2 items moved.');
    expect(mergeOutcome(a!, b!, 1)).toBe('Merged #old into #new: 1 item moved.');
  });
});
