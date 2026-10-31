import { describe, expect, it } from 'vitest';
import { TAGS_PER_ITEM_MAX } from './limits.js';
import { mergeItemMeta, type MetaMergeOutcome, type MetaSide } from './merge.js';
import type { ItemMeta } from './item.js';

const C1 = '01890000-0000-7000-8000-000000000001';
const C2 = '01890000-0000-7000-8000-000000000002';
const base: ItemMeta = { type: 'note', title: 'Base', pinned: false, archived: false, needsReview: false, trashedAt: null, collectionIds: [C1], tags: ['a', 'b'] };
const side = (patch: Partial<ItemMeta>, updatedAt: string, deviceId = 'dev-a'): MetaSide => ({ meta: { ...base, ...patch }, updatedAt, deviceId });
const T1 = '2026-10-01T10:00:00.000Z';
const T2 = '2026-10-01T11:00:00.000Z';

function merged(outcome: MetaMergeOutcome) {
  if (outcome.kind !== 'merged') throw new Error('expected merged, got ' + outcome.kind);
  return outcome;
}

describe('mergeItemMeta last-writer-wins fields', () => {
  it('takes a change made on one side only, whichever side is later', () => {
    const local = side({ title: 'Local' }, T1);
    const remote = side({ pinned: true }, T2, 'dev-b');
    const out = merged(mergeItemMeta(base, local, remote));
    expect(out.meta).toMatchObject({ title: 'Local', pinned: true });
    expect(out.updatedAt).toBe(T2);
  });

  it('settles a concurrent change by updatedAt, then by deviceId', () => {
    const early = side({ title: 'Early' }, T1, 'dev-z');
    const late = side({ title: 'Late' }, T2, 'dev-a');
    expect(merged(mergeItemMeta(base, early, late)).meta.title).toBe('Late');
    const tieA = side({ title: 'FromA' }, T1, 'dev-a');
    const tieB = side({ title: 'FromB' }, T1, 'dev-b');
    expect(merged(mergeItemMeta(base, tieA, tieB)).meta.title).toBe('FromB');
  });

  it('is symmetric in local and remote', () => {
    const a = side({ title: 'A', archived: true, tags: ['a', 'x'] }, T1, 'dev-a');
    const b = side({ title: 'B', pinned: true, tags: ['b', 'y'], collectionIds: [C1, C2] }, T2, 'dev-b');
    const ab = merged(mergeItemMeta(base, a, b));
    const ba = merged(mergeItemMeta(base, b, a));
    expect(ab.meta).toEqual(ba.meta);
    expect(ab.updatedAt).toBe(ba.updatedAt);
  });

  it('flags changed relative to local', () => {
    const same = side({}, T1);
    expect(merged(mergeItemMeta(base, same, side({}, T2, 'dev-b'))).changed).toBe(false);
    expect(merged(mergeItemMeta(base, same, side({ pinned: true }, T2, 'dev-b'))).changed).toBe(true);
  });
});

describe('mergeItemMeta add-wins sets', () => {
  it('unions concurrent additions', () => {
    const out = merged(mergeItemMeta(base, side({ tags: ['a', 'b', 'x'] }, T1), side({ tags: ['a', 'b', 'y'], collectionIds: [C1, C2] }, T2, 'dev-b')));
    expect(out.meta.tags).toEqual(['a', 'b', 'x', 'y']);
    expect(out.meta.collectionIds).toEqual([C1, C2]);
  });

  it('drops an element one side removed and the other left alone', () => {
    const out = merged(mergeItemMeta(base, side({ tags: ['a'] }, T1), side({}, T2, 'dev-b')));
    expect(out.meta.tags).toEqual(['a']);
  });

  it('keeps an element one side removed while the other side added it afresh', () => {
    const withoutBase = merged(mergeItemMeta(null, side({ tags: ['a'] }, T1), side({ tags: ['a', 'n'] }, T2, 'dev-b')));
    expect(withoutBase.meta.tags).toEqual(['a', 'n']);
  });

  it('sorts the result so replicas agree byte for byte', () => {
    const out = merged(mergeItemMeta(base, side({ tags: ['b', 'a', 'z'] }, T1), side({ tags: ['m', 'a', 'b'] }, T2, 'dev-b')));
    expect(out.meta.tags).toEqual(['a', 'b', 'm', 'z']);
  });
});

describe('mergeItemMeta type immutability', () => {
  it('rejects a side whose type differs', () => {
    expect(mergeItemMeta(base, side({ type: 'file' }, T1), side({}, T2, 'dev-b'))).toEqual({ kind: 'rejected', reason: 'type-immutable' });
    expect(mergeItemMeta(base, side({ type: 'file' }, T1), side({ type: 'file' }, T2, 'dev-b'))).toEqual({ kind: 'rejected', reason: 'type-immutable' });
  });
});

describe('mergeItemMeta trash and edit', () => {
  it('keeps an edited item in the trash, resets the clock and flags it for review', () => {
    const trashed = side({ trashedAt: T1 }, T1, 'dev-a');
    const edited = side({ title: 'Edited' }, T2, 'dev-b');
    for (const [l, r] of [[trashed, edited], [edited, trashed]]) {
      const out = merged(mergeItemMeta(base, l, r));
      expect(out.meta).toMatchObject({ title: 'Edited', trashedAt: T2, needsReview: true });
    }
  });

  it('leaves a plain trash alone when the other side did not edit', () => {
    const out = merged(mergeItemMeta(base, side({ trashedAt: T1 }, T1), side({}, T2, 'dev-b')));
    expect(out.meta).toMatchObject({ trashedAt: T1, needsReview: false });
  });

  it('lets a restore on one side win over an untouched trash', () => {
    const trashedBase: ItemMeta = { ...base, trashedAt: T1 };
    const out = merged(mergeItemMeta(trashedBase, { meta: { ...base }, updatedAt: T2, deviceId: 'dev-a' }, { meta: trashedBase, updatedAt: T1, deviceId: 'dev-b' }));
    expect(out.meta.trashedAt).toBeNull();
  });
});

describe('mergeItemMeta conflict copy', () => {
  it('forks the losing side into a flagged conflict-of copy when the union overflows a limit', () => {
    const many = (prefix: string) => Array.from({ length: TAGS_PER_ITEM_MAX }, (_, i) => prefix + i);
    const early = side({ tags: many('p') }, T1, 'dev-a');
    const late = side({ tags: many('q') }, T2, 'dev-b');
    const out = mergeItemMeta(base, early, late);
    if (out.kind !== 'conflict') throw new Error('expected conflict');
    expect(out.reason).toBe('limit-exceeded');
    expect(out.meta.tags).toEqual(many('q').sort());
    expect(out.copy).toMatchObject({ needsReview: true, link: { kind: 'conflict-of' } });
    expect(out.copy.meta.tags).toEqual(many('p').sort());
    expect(out.copy.meta.needsReview).toBe(true);
    const swapped = mergeItemMeta(base, late, early);
    expect(swapped).toEqual(out);
  });
});
