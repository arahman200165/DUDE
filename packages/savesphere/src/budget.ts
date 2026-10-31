/**
 * Replica budget and attachment eviction planning (PD-171, PD-174). Budgets are 10 GiB on desktop and 2 GiB on Android,
 * owner-adjustable and device-scoped. Metadata, documents, the update log and the search index are never evicted: only
 * attachments that are not pinned go, least recently used first. The planner is pure; the replica deletes what it returns.
 */
export const GIB = 1024 * 1024 * 1024;
export const MIB = 1024 * 1024;

export const REPLICA_PLATFORMS = ['desktop', 'android'] as const;
export type ReplicaPlatform = (typeof REPLICA_PLATFORMS)[number];

export const DEFAULT_BUDGET_BYTES: Record<ReplicaPlatform, number> = { desktop: 10 * GIB, android: 2 * GIB };

/** The owner may set a budget between these bounds. */
export const BUDGET_LIMITS = { minBytes: 256 * MIB, maxBytes: 1024 * GIB } as const;

export function defaultBudgetBytes(platform: ReplicaPlatform): number {
  return DEFAULT_BUDGET_BYTES[platform];
}

export type BudgetValidation = { ok: true; bytes: number } | { ok: false; error: string };

export function validateBudgetBytes(input: unknown): BudgetValidation {
  if (typeof input !== 'number' || !Number.isInteger(input)) return { ok: false, error: 'budget must be a whole number of bytes' };
  if (input < BUDGET_LIMITS.minBytes || input > BUDGET_LIMITS.maxBytes) return { ok: false, error: `budget must be ${BUDGET_LIMITS.minBytes} to ${BUDGET_LIMITS.maxBytes} bytes` };
  return { ok: true, bytes: input };
}

export interface ReplicaAttachment {
  /** SHA-256 hex of the blob. */
  sha256: string;
  sizeBytes: number;
  /** Pinned attachments are never evicted. */
  pinned: boolean;
  /** Epoch milliseconds of the last open or download. */
  lastAccessedAt: number;
}

export interface EvictionInput {
  attachments: readonly ReplicaAttachment[];
  /** Bytes of metadata, documents, update log and search index: counted against the budget, never evicted. */
  unevictableBytes: number;
  budgetBytes: number;
}

export interface EvictionPlan {
  /** SHA-256 values to evict, in eviction order (least recently used first). */
  evict: string[];
  usedBytes: number;
  /** Bytes in use after the evictions. */
  remainingBytes: number;
  /** True when the pinned attachments and unevictable data alone exceed the budget: eviction cannot reach it. */
  overBudget: boolean;
}

/** Evict unpinned attachments, least recently used first (ties: smaller SHA-256 first), until usage fits the budget. */
export function planEviction(input: EvictionInput): EvictionPlan {
  const total = input.attachments.reduce((sum, a) => sum + a.sizeBytes, 0);
  const usedBytes = input.unevictableBytes + total;
  const candidates = input.attachments
    .filter((a) => !a.pinned)
    .sort((a, b) => a.lastAccessedAt - b.lastAccessedAt || (a.sha256 < b.sha256 ? -1 : a.sha256 > b.sha256 ? 1 : 0));
  const evict: string[] = [];
  let remaining = usedBytes;
  for (const candidate of candidates) {
    if (remaining <= input.budgetBytes) break;
    evict.push(candidate.sha256);
    remaining -= candidate.sizeBytes;
  }
  return { evict, usedBytes, remainingBytes: remaining, overBudget: remaining > input.budgetBytes };
}

export interface BudgetPreview {
  /** Bytes the first sync would download: documents and metadata plus the attachments it would fetch. */
  downloadBytes: number;
  budgetBytes: number;
  fits: boolean;
  /** Bytes over the budget, zero when it fits. */
  overByBytes: number;
}

/** The first-sync prompt of PD-171: whether a planned download fits the budget, before anything is downloaded. */
export function previewDownload(downloadBytes: number, budgetBytes: number): BudgetPreview {
  const overByBytes = Math.max(0, downloadBytes - budgetBytes);
  return { downloadBytes, budgetBytes, fits: overByBytes === 0, overByBytes };
}
