import { afterEach, describe, expect, it } from 'vitest';
import { SaveSphereError } from './index.js';
import { DEVICE_A, OWNER, openNotesFixture } from './notes-fixture.js';

let fx: ReturnType<typeof openNotesFixture>;
afterEach(() => fx?.close());

const fail = (fn: () => unknown): SaveSphereError => {
  try { fn(); } catch (error) { if (error instanceof SaveSphereError) return error; throw error; }
  throw new Error('expected a SaveSphereError');
};

describe('tags service', () => {
  it('creates on use and treats names as unique ignoring case, Unicode included', () => {
    fx = openNotesFixture();
    const first = fx.tags.ensure('Project', OWNER);
    expect(fx.tags.ensure('#project', OWNER).id).toBe(first.id);
    expect(fx.tags.ensure('  PROJECT ', OWNER).id).toBe(first.id);
    expect(fx.tags.ensure('Ärger', OWNER).id).toBe(fx.tags.ensure('ärger', OWNER).id);
    expect(fx.tags.list().map((tag) => tag.name)).toEqual(['project', 'ärger']);
    expect(fail(() => fx.tags.ensure('   ', OWNER)).code).toBe('invalid');
    expect(fail(() => fx.tags.ensure('a,b', OWNER)).code).toBe('invalid');
    expect(fail(() => fx.tags.ensure('x'.repeat(65), OWNER)).code).toBe('invalid');
  });

  it('tags and untags an item idempotently, moving its revision and feeding the pair', () => {
    fx = openNotesFixture();
    const item = fx.items.create({ type: 'note' }, OWNER);
    expect(fx.tags.addToItem(item.id, 'Idea', DEVICE_A)).toEqual({ added: true });
    expect(fx.tags.addToItem(item.id, 'idea', DEVICE_A)).toEqual({ added: false });
    expect(fx.items.get(item.id)).toMatchObject({ tags: ['idea'], revision: 2 });
    const tag = fx.tags.list()[0]!;
    expect(tag).toMatchObject({ name: 'idea', itemCount: 1 });
    expect(fx.tags.removeFromItem(item.id, 'IDEA', DEVICE_A)).toEqual({ removed: true });
    expect(fx.tags.removeFromItem(item.id, 'idea', DEVICE_A)).toEqual({ removed: false });
    expect(fx.tags.list()[0]!.itemCount).toBe(0);
    expect(fx.db.prepare("SELECT COUNT(*) AS n FROM tombstones WHERE entity_kind = 'item-tag' AND entity_id = ?").get(`${item.id}:${tag.id}`)).toEqual({ n: 1 });
    expect(fail(() => fx.tags.addToItem('00000000-0000-7000-8000-000000000000', 'x', OWNER)).code).toBe('not-found');
  });

  it('counts items that carry a tag but not trashed ones', () => {
    fx = openNotesFixture();
    const a = fx.items.create({ type: 'note', tags: ['t'] }, OWNER);
    fx.items.create({ type: 'note', tags: ['t'] }, OWNER);
    expect(fx.tags.list()[0]!.itemCount).toBe(2);
    fx.items.trash(a.id, OWNER);
    expect(fx.tags.list()[0]!.itemCount).toBe(1);
  });

  it('renames, refuses a clash, and merges one tag into another', () => {
    fx = openNotesFixture();
    const both = fx.items.create({ type: 'note', tags: ['old', 'new'] }, OWNER);
    const onlyOld = fx.items.create({ type: 'note', tags: ['old'] }, OWNER);
    const trashed = fx.items.create({ type: 'note', tags: ['old'] }, OWNER);
    fx.items.trash(trashed.id, OWNER);
    const old = fx.tags.ensure('old', OWNER);
    const next = fx.tags.ensure('new', OWNER);
    expect(fail(() => fx.tags.rename(old.id, 'NEW', OWNER)).code).toBe('tag-exists');
    expect(fx.tags.rename(old.id, 'Older', OWNER).name).toBe('older');
    expect(fail(() => fx.tags.merge(old.id, old.id, OWNER)).code).toBe('invalid');
    fx.advance();
    const trashedBefore = fx.items.get(trashed.id)!;
    const result = fx.tags.merge(old.id, next.id, OWNER);
    expect(result.moved).toBe(3);
    expect(result.tag).toMatchObject({ id: next.id, itemCount: 2 });
    expect(fx.tags.get(old.id)).toBeUndefined();
    expect(fx.items.get(both.id)!.tags).toEqual(['new']);
    expect(fx.items.get(onlyOld.id)!.tags).toEqual(['new']);
    // Housekeeping: a trashed item keeps its clock and is not flagged.
    expect(fx.items.get(trashed.id)).toMatchObject({ tags: ['new'], trashedAt: trashedBefore.trashedAt, needsReview: false, updatedAt: trashedBefore.updatedAt });
    expect(fx.db.prepare("SELECT COUNT(*) AS n FROM tombstones WHERE entity_kind = 'tag' AND entity_id = ?").get(old.id)).toEqual({ n: 1 });
  });
});
