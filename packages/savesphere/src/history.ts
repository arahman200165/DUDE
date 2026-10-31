/**
 * Version history planning (PD-165, PD-166), pure and clocked by the caller. The Hub's daily `savesphere.history-thin` job
 * feeds `planThinning` one item's snapshots and deletes exactly what it returns in `remove`.
 */
export const MS_PER_DAY = 24 * 60 * 60 * 1000;
/** An idle snapshot is taken after this much quiet (PD-166). */
export const IDLE_QUIET_MS = 5 * 60 * 1000;
/** ...and at most once per this interval per document (PD-166). */
export const MIN_SNAPSHOT_INTERVAL_MS = 5 * 60 * 1000;

/**
 * `idle` (document) and `metadata` (a metadata revision is a version like a document snapshot, PD-165) are the thinnable
 * history kinds. `named` and `pre-restore` snapshots are pinned: the owner asked for them, or a restore needs them to be
 * undoable. `original` marks captured or imported original files, which are never thinned or replaced (PD-130).
 */
export const SNAPSHOT_KINDS = ['idle', 'metadata', 'named', 'pre-restore', 'original'] as const;
export type SnapshotKind = (typeof SNAPSHOT_KINDS)[number];

export interface HistorySnapshot {
  id: string;
  kind: SnapshotKind;
  /** Epoch milliseconds. */
  createdAt: number;
  /** An owner pin keeps any snapshot regardless of kind. */
  pinned?: boolean;
}

/** `keepAllDays`: every snapshot is kept this long. Until `dailyUntilDays`: one per UTC day. After: one per UTC month. */
export interface TierSettings {
  keepAllDays: number;
  dailyUntilDays: number;
}

export const DEFAULT_TIER_SETTINGS: TierSettings = { keepAllDays: 90, dailyUntilDays: 365 };

/** Floors and ceilings that keep history from being turned off (PD-165). The monthly tier has no setting and always exists. */
export const TIER_LIMITS = {
  keepAllDays: { min: 14, max: 3650 },
  dailyUntilDays: { min: 90, max: 3650 },
  /** The daily tier must reach at least this many days past the keep-all tier. */
  minDailySpanDays: 30,
} as const;

export type TierValidation = { ok: true; settings: TierSettings } | { ok: false; errors: string[] };

export function validateTierSettings(input: unknown): TierValidation {
  const errors: string[] = [];
  const value = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
  const keepAllDays = value.keepAllDays;
  const dailyUntilDays = value.dailyUntilDays;
  const integer = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n);
  if (!integer(keepAllDays)) errors.push('keepAllDays must be a whole number of days');
  else if (keepAllDays < TIER_LIMITS.keepAllDays.min || keepAllDays > TIER_LIMITS.keepAllDays.max) errors.push(`keepAllDays must be ${TIER_LIMITS.keepAllDays.min} to ${TIER_LIMITS.keepAllDays.max}`);
  if (!integer(dailyUntilDays)) errors.push('dailyUntilDays must be a whole number of days');
  else if (dailyUntilDays < TIER_LIMITS.dailyUntilDays.min || dailyUntilDays > TIER_LIMITS.dailyUntilDays.max) errors.push(`dailyUntilDays must be ${TIER_LIMITS.dailyUntilDays.min} to ${TIER_LIMITS.dailyUntilDays.max}`);
  if (errors.length === 0 && integer(keepAllDays) && integer(dailyUntilDays) && dailyUntilDays < keepAllDays + TIER_LIMITS.minDailySpanDays) {
    errors.push(`dailyUntilDays must be at least ${TIER_LIMITS.minDailySpanDays} days after keepAllDays`);
  }
  if (errors.length > 0 || !integer(keepAllDays) || !integer(dailyUntilDays)) return { ok: false, errors };
  return { ok: true, settings: { keepAllDays, dailyUntilDays } };
}

export interface ThinningPlan {
  keep: string[];
  remove: string[];
}

const isThinnable = (snapshot: HistorySnapshot): boolean => (snapshot.kind === 'idle' || snapshot.kind === 'metadata') && snapshot.pinned !== true;

function bucketOf(createdAt: number, monthly: boolean): string {
  const d = new Date(createdAt);
  const day = monthly ? '' : '-' + String(d.getUTCDate()).padStart(2, '0');
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}${day}`;
}

/**
 * Decide which snapshots survive. Pinned, named, pre-restore and `original` entries and anything newer than `keepAllDays`
 * (or dated in the future) are always kept. Older `idle` and `metadata` snapshots thin independently per kind to the newest
 * one per UTC day until `dailyUntilDays`, then to the newest one per UTC month; ties go to the greater ID so the plan is
 * deterministic. Output arrays are sorted by creation time, then ID.
 */
export function planThinning(snapshots: readonly HistorySnapshot[], now: number, tiers: TierSettings = DEFAULT_TIER_SETTINGS): ThinningPlan {
  const keep = new Set<string>();
  const newest = new Map<string, HistorySnapshot>();
  for (const snapshot of snapshots) {
    const ageDays = (now - snapshot.createdAt) / MS_PER_DAY;
    if (!isThinnable(snapshot) || ageDays <= tiers.keepAllDays) { keep.add(snapshot.id); continue; }
    const key = `${snapshot.kind}|${ageDays <= tiers.dailyUntilDays ? 'd' : 'm'}|${bucketOf(snapshot.createdAt, ageDays > tiers.dailyUntilDays)}`;
    const current = newest.get(key);
    if (current === undefined || snapshot.createdAt > current.createdAt || (snapshot.createdAt === current.createdAt && snapshot.id > current.id)) newest.set(key, snapshot);
  }
  for (const snapshot of newest.values()) keep.add(snapshot.id);
  const order = [...snapshots].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { keep: order.filter((s) => keep.has(s.id)).map((s) => s.id), remove: order.filter((s) => !keep.has(s.id)).map((s) => s.id) };
}

export interface SnapshotClock {
  /** The document changed since the last snapshot was taken. */
  dirty: boolean;
  /** Epoch milliseconds of the most recent edit. */
  lastEditAt: number;
  /** Epoch milliseconds of the most recent snapshot, or null when none exists. */
  lastSnapshotAt: number | null;
  now: number;
}

/** PD-166: snapshot after 5 minutes of quiet, at most once per 5 minutes per document, and only when something changed. */
export function shouldSnapshot(clock: SnapshotClock): boolean {
  if (!clock.dirty) return false;
  if (clock.now - clock.lastEditAt < IDLE_QUIET_MS) return false;
  return clock.lastSnapshotAt === null || clock.now - clock.lastSnapshotAt >= MIN_SNAPSHOT_INTERVAL_MS;
}
