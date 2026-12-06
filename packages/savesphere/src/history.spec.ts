import { describe, expect, it } from 'vitest';
import { DEFAULT_TIER_SETTINGS, IDLE_QUIET_MS, MIN_SNAPSHOT_INTERVAL_MS, MS_PER_DAY, planThinning, shouldSnapshot, validateTierSettings, type HistorySnapshot, type SnapshotKind } from './history.js';

const NOW = Date.UTC(2027, 5, 15, 12, 0, 0);
const at = (daysAgo: number, hour = 0) => NOW - daysAgo * MS_PER_DAY + hour * 3_600_000;
const snap = (id: string, createdAt: number, kind: SnapshotKind = 'idle', pinned?: boolean): HistorySnapshot => ({ id, kind, createdAt, ...(pinned ? { pinned } : {}) });

describe('planThinning', () => {
  it('keeps every snapshot inside the keep-all tier', () => {
    const snapshots = [snap('a', at(1)), snap('b', at(1, 1)), snap('c', at(89)), snap('d', at(90))];
    expect(planThinning(snapshots, NOW)).toEqual({ keep: ['d', 'c', 'a', 'b'], remove: [] });
  });

  it('thins to the newest snapshot per UTC day between 90 days and a year', () => {
    const day = Date.UTC(2027, 2, 1);
    const snapshots = [snap('m1', day + 1 * 3_600_000), snap('m2', day + 5 * 3_600_000), snap('m3', day + 9 * 3_600_000), snap('next', day + MS_PER_DAY)];
    const plan = planThinning(snapshots, NOW);
    expect(plan.keep).toEqual(['m3', 'next']);
    expect(plan.remove).toEqual(['m1', 'm2']);
  });

  it('thins to the newest snapshot per UTC month after a year', () => {
    const snapshots = [snap('j1', Date.UTC(2025, 0, 3)), snap('j2', Date.UTC(2025, 0, 20)), snap('f1', Date.UTC(2025, 1, 2))];
    const plan = planThinning(snapshots, NOW);
    expect(plan.keep).toEqual(['j2', 'f1']);
    expect(plan.remove).toEqual(['j1']);
  });

  it('never removes original, named, pre-restore or pinned entries, however old', () => {
    const old = Date.UTC(2024, 0, 1);
    const snapshots = [
      snap('o1', old, 'original'), snap('o2', old + 1000, 'original'), snap('n1', old, 'named'), snap('n2', old + 1000, 'named'),
      snap('p1', old, 'pre-restore'), snap('p2', old + 1000, 'pre-restore'), snap('k1', old, 'idle', true), snap('k2', old + 1000, 'idle', true),
    ];
    expect(planThinning(snapshots, NOW).remove).toEqual([]);
  });

  it('does not let an original count as the kept snapshot of its bucket', () => {
    const old = Date.UTC(2025, 0, 3);
    const plan = planThinning([snap('orig', old + 5000, 'original'), snap('idle', old)], NOW);
    expect(plan).toEqual({ keep: ['idle', 'orig'], remove: [] });
  });

  it('thins idle snapshots and metadata revisions as separate series', () => {
    const old = Date.UTC(2025, 0, 3);
    const plan = planThinning([snap('i', old), snap('m', old + 1000, 'metadata'), snap('i2', old + 2000)], NOW);
    expect(plan.remove).toEqual(['i']);
    expect(plan.keep).toEqual(['m', 'i2']);
  });

  it('keeps future-dated snapshots and breaks ties by ID', () => {
    expect(planThinning([snap('f', NOW + MS_PER_DAY)], NOW).remove).toEqual([]);
    const old = Date.UTC(2025, 0, 3);
    expect(planThinning([snap('a', old), snap('b', old)], NOW)).toEqual({ keep: ['b'], remove: ['a'] });
  });

  it('treats exactly 90 days as inside the keep-all tier and a moment past it as the daily tier', () => {
    const edge = NOW - 90 * MS_PER_DAY;
    // Two snapshots on the same UTC day: at exactly 90 days both stay, one millisecond older and the older of the pair is thinned.
    expect(planThinning([snap('a', edge), snap('b', edge + 1000)], NOW).remove).toEqual([]);
    expect(planThinning([snap('a', edge - 2000), snap('b', edge - 1000)], NOW).remove).toEqual(['a']);
  });

  it('switches from daily to monthly buckets just past one year and keeps the newest of each month', () => {
    const edge = NOW - 365 * MS_PER_DAY;
    // At exactly 365 days a snapshot is still in the daily tier: two on different days both stay.
    expect(planThinning([snap('d1', edge), snap('d2', edge + MS_PER_DAY - 1000)], NOW).remove).toEqual([]);
    // Past a year the same month collapses to its newest snapshot, even on different days.
    const june = Date.UTC(2026, 5, 1);
    expect(planThinning([snap('j1', june - 5 * MS_PER_DAY), snap('j2', june - 4 * MS_PER_DAY), snap('j3', june - 3 * MS_PER_DAY)], NOW).remove).toEqual(['j1', 'j2']);
    expect(planThinning([snap('may', Date.UTC(2026, 4, 30)), snap('jun', june)], NOW).remove).toEqual([]);
  });

  it('is idempotent: planning the survivors again removes nothing', () => {
    const many = Array.from({ length: 400 }, (_, i) => snap(`s${i}`, NOW - i * 2 * 3_600_000 * 7));
    const first = planThinning(many, NOW);
    expect(first.remove.length).toBeGreaterThan(0);
    const survivors = many.filter((s) => first.keep.includes(s.id));
    expect(planThinning(survivors, NOW).remove).toEqual([]);
  });

  it('honours owner tiers', () => {
    const tiers = { keepAllDays: 14, dailyUntilDays: 90 };
    const day = at(30);
    const plan = planThinning([snap('x', day), snap('y', day + 1000)], NOW, tiers);
    expect(plan.remove).toEqual(['x']);
    expect(planThinning([snap('x', day), snap('y', day + 1000)], NOW, DEFAULT_TIER_SETTINGS).remove).toEqual([]);
  });
});

describe('validateTierSettings', () => {
  it('accepts the defaults and values at the floors', () => {
    expect(validateTierSettings(DEFAULT_TIER_SETTINGS)).toEqual({ ok: true, settings: DEFAULT_TIER_SETTINGS });
    expect(validateTierSettings({ keepAllDays: 14, dailyUntilDays: 90 }).ok).toBe(true);
  });

  it('refuses values below the floors so history cannot be turned off', () => {
    expect(validateTierSettings({ keepAllDays: 0, dailyUntilDays: 365 }).ok).toBe(false);
    expect(validateTierSettings({ keepAllDays: 13, dailyUntilDays: 365 }).ok).toBe(false);
    expect(validateTierSettings({ keepAllDays: 90, dailyUntilDays: 89 }).ok).toBe(false);
    expect(validateTierSettings({ keepAllDays: 90, dailyUntilDays: 100 }).ok).toBe(false);
  });

  it('refuses non-integers, missing fields and values above the ceiling', () => {
    expect(validateTierSettings({ keepAllDays: 90.5, dailyUntilDays: 365 }).ok).toBe(false);
    expect(validateTierSettings({ keepAllDays: 90 }).ok).toBe(false);
    expect(validateTierSettings(null).ok).toBe(false);
    expect(validateTierSettings({ keepAllDays: 4000, dailyUntilDays: 5000 }).ok).toBe(false);
  });
});

describe('shouldSnapshot', () => {
  const base = { dirty: true, lastEditAt: NOW - IDLE_QUIET_MS, lastSnapshotAt: null, now: NOW };

  it('snapshots after five quiet minutes', () => {
    expect(shouldSnapshot(base)).toBe(true);
    expect(shouldSnapshot({ ...base, lastEditAt: NOW - IDLE_QUIET_MS + 1 })).toBe(false);
  });

  it('needs something to have changed', () => {
    expect(shouldSnapshot({ ...base, dirty: false })).toBe(false);
  });

  it('takes at most one snapshot per five minutes', () => {
    expect(shouldSnapshot({ ...base, lastSnapshotAt: NOW - MIN_SNAPSHOT_INTERVAL_MS + 1 })).toBe(false);
    expect(shouldSnapshot({ ...base, lastSnapshotAt: NOW - MIN_SNAPSHOT_INTERVAL_MS })).toBe(true);
  });
});
