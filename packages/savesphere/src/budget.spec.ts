import { describe, expect, it } from 'vitest';
import { BUDGET_LIMITS, GIB, MIB, defaultBudgetBytes, planEviction, previewDownload, validateBudgetBytes, type ReplicaAttachment } from './budget.js';

const att = (sha: string, sizeBytes: number, lastAccessedAt: number, pinned = false): ReplicaAttachment => ({ sha256: sha, sizeBytes, pinned, lastAccessedAt });

describe('budgets', () => {
  it('default to 10 GiB on desktop and 2 GiB on Android', () => {
    expect(defaultBudgetBytes('desktop')).toBe(10 * GIB);
    expect(defaultBudgetBytes('android')).toBe(2 * GIB);
  });

  it('accept whole-byte values inside the owner bounds', () => {
    expect(validateBudgetBytes(5 * GIB)).toEqual({ ok: true, bytes: 5 * GIB });
    expect(validateBudgetBytes(BUDGET_LIMITS.minBytes - 1).ok).toBe(false);
    expect(validateBudgetBytes(BUDGET_LIMITS.maxBytes + 1).ok).toBe(false);
    expect(validateBudgetBytes(1.5 * GIB + 0.5).ok).toBe(false);
    expect(validateBudgetBytes('2GiB').ok).toBe(false);
  });
});

describe('planEviction', () => {
  it('evicts nothing when usage fits', () => {
    const plan = planEviction({ attachments: [att('a', 100, 1)], unevictableBytes: 50, budgetBytes: 150 });
    expect(plan).toEqual({ evict: [], usedBytes: 150, remainingBytes: 150, overBudget: false });
  });

  it('evicts the least recently used unpinned attachments until it fits', () => {
    const attachments = [att('new', 100, 30), att('old', 100, 10), att('mid', 100, 20)];
    const plan = planEviction({ attachments, unevictableBytes: 0, budgetBytes: 150 });
    expect(plan.evict).toEqual(['old', 'mid']);
    expect(plan.remainingBytes).toBe(100);
    expect(plan.overBudget).toBe(false);
    expect(attachments.map((a) => a.sha256)).toEqual(['new', 'old', 'mid']);
  });

  it('never evicts a pinned attachment, and reports when that leaves it over budget', () => {
    const attachments = [att('pin', 500, 1, true), att('free', 100, 2)];
    const plan = planEviction({ attachments, unevictableBytes: 200, budgetBytes: 400 });
    expect(plan.evict).toEqual(['free']);
    expect(plan.remainingBytes).toBe(700);
    expect(plan.overBudget).toBe(true);
  });

  it('counts unevictable metadata and documents against the budget but never evicts them', () => {
    const plan = planEviction({ attachments: [], unevictableBytes: 3 * GIB, budgetBytes: 2 * GIB });
    expect(plan).toMatchObject({ evict: [], overBudget: true });
  });

  it('orders ties deterministically', () => {
    const plan = planEviction({ attachments: [att('b', 10, 5), att('a', 10, 5)], unevictableBytes: 0, budgetBytes: 10 });
    expect(plan.evict).toEqual(['a']);
  });
});

describe('previewDownload', () => {
  it('reports whether the first sync fits before anything is downloaded', () => {
    expect(previewDownload(1 * GIB, 2 * GIB)).toEqual({ downloadBytes: GIB, budgetBytes: 2 * GIB, fits: true, overByBytes: 0 });
    expect(previewDownload(2 * GIB + 5 * MIB, 2 * GIB)).toMatchObject({ fits: false, overByBytes: 5 * MIB });
  });
});
