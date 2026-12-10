import { planEviction, validateBudgetBytes } from '@dude-devtools/savesphere';
import type { EvictionPlan } from '@dude-devtools/savesphere';
import { allRows, getRow, transaction } from '@dude-devtools/sqlite-store';
import type { ReplicaContext } from './replica-context.js';
import { isoNow } from './replica-context.js';
import { ReplicaError } from './replica-types.js';
import type { ReplicaUsage } from './replica-types.js';

/**
 * Attachment blobs in the replica (PD-171, PD-174). Only attachment bytes are ever evicted: metadata, documents, the update log and both
 * FTS indexes (all inside the SQLite file) count against the budget but are never removed. A blob is PINNED, and so never evicted, when any
 * attachment that references it belongs to a pinned item, or is the `original` of an item that is not in the trash (a File item's file never
 * leaves the item, PD-156). Everything else is evicted least recently used first by the portable planner.
 */

const PINNED_SQL = `EXISTS (
  SELECT 1 FROM attachments a JOIN items i ON i.item_id = a.item_id
  WHERE a.sha256 = b.sha256 AND (i.pinned = 1 OR (a.role = 'original' AND i.trashed_at IS NULL)))`;

export function usage(ctx: ReplicaContext, budgetBytes: number): ReplicaUsage {
  const { db } = ctx;
  const pages = getRow<{ n: number; size: number }>(db.prepare('SELECT (SELECT page_count FROM pragma_page_count) AS n, (SELECT page_size FROM pragma_page_size) AS size'));
  const databaseBytes = (pages?.n ?? 0) * (pages?.size ?? 0);
  const blobBytes = getRow<{ n: number }>(db.prepare("SELECT COALESCE(SUM(size), 0) AS n FROM blobs WHERE state = 'present'"))?.n ?? 0;
  const usedBytes = databaseBytes + blobBytes;
  return { databaseBytes, blobBytes, usedBytes, budgetBytes, overBudget: usedBytes > budgetBytes };
}

export interface BlobFetch {
  sha256: string;
  size: number;
  pinned: boolean;
  /** Bytes already on disk from an interrupted download. */
  resumeFrom: number;
}

export interface BlobFetchPlan {
  fetch: BlobFetch[];
  /** Candidates left out because they would not fit the remaining budget. */
  skippedForBudget: number;
  remainingBytes: number;
}

/** Which missing blobs to download now: attachments of live items, pinned first then newest first, while they fit what is left of the budget. */
export function planBlobFetches(ctx: ReplicaContext, budgetBytes: number): BlobFetchPlan {
  const { db } = ctx;
  const rows = allRows<{ sha256: string; size: number; pinned: number }>(
    db.prepare(`
      SELECT b.sha256 AS sha256, b.size AS size, ${PINNED_SQL} AS pinned, MAX(a.created_at) AS newest
      FROM blobs b JOIN attachments a ON a.sha256 = b.sha256 JOIN items i ON i.item_id = a.item_id
      WHERE b.state != 'present' AND a.trashed_at IS NULL AND i.trashed_at IS NULL
      GROUP BY b.sha256 ORDER BY pinned DESC, newest DESC, b.sha256`),
  );
  const start = usage(ctx, budgetBytes);
  let remaining = Math.max(0, budgetBytes - start.usedBytes);
  const fetch: BlobFetch[] = [];
  let skipped = 0;
  for (const row of rows) {
    if (row.size > remaining) { skipped++; continue; }
    remaining -= row.size;
    fetch.push({ sha256: row.sha256, size: row.size, pinned: row.pinned === 1, resumeFrom: ctx.blobs.partialSize(row.sha256) });
  }
  return { fetch, skippedForBudget: skipped, remainingBytes: remaining };
}

export function markBlobPresent(ctx: ReplicaContext, sha256: string): void {
  ctx.db.prepare("UPDATE blobs SET state = 'present', fetched_at = ?, last_access_at = ?, last_error = NULL WHERE sha256 = ?").run(isoNow(ctx), ctx.now().getTime(), sha256);
  ctx.emit({ kind: 'blobs', sha256s: [sha256] });
}

export function markBlobFailed(ctx: ReplicaContext, sha256: string, message: string): void {
  ctx.db.prepare('UPDATE blobs SET last_error = ? WHERE sha256 = ?').run(message.slice(0, 300), sha256);
}

export function touchBlob(ctx: ReplicaContext, sha256: string): void {
  ctx.db.prepare("UPDATE blobs SET last_access_at = ? WHERE sha256 = ? AND state = 'present'").run(ctx.now().getTime(), sha256);
}

/** The bytes of a stored blob (`end` inclusive); counts as a use for the LRU. Null when the blob is not on this device. */
export function readBlob(ctx: ReplicaContext, sha256: string, start?: number, end?: number): Uint8Array | null {
  const row = getRow<{ state: string }>(ctx.db.prepare('SELECT state FROM blobs WHERE sha256 = ?'), sha256);
  if (row === undefined || row.state !== 'present') return null;
  const bytes = ctx.blobs.read(sha256, start, end);
  if (bytes !== null) touchBlob(ctx, sha256);
  return bytes;
}

/** Evicts unpinned blobs, least recently used first, until usage fits the budget. Never touches metadata, documents or pinned blobs. */
export function enforceBudget(ctx: ReplicaContext, budgetBytes: number): EvictionPlan {
  const { db } = ctx;
  const present = allRows<{ sha256: string; size: number; last_access_at: number; pinned: number }>(
    db.prepare(`SELECT b.sha256 AS sha256, b.size AS size, b.last_access_at AS last_access_at, ${PINNED_SQL} AS pinned FROM blobs b WHERE b.state = 'present'`),
  );
  const start = usage(ctx, budgetBytes);
  const plan = planEviction({
    attachments: present.map((p) => ({ sha256: p.sha256, sizeBytes: p.size, pinned: p.pinned === 1, lastAccessedAt: p.last_access_at })),
    unevictableBytes: start.databaseBytes,
    budgetBytes,
  });
  if (plan.evict.length > 0) {
    transaction(db, () => {
      const reset = db.prepare("UPDATE blobs SET state = 'absent', last_access_at = 0 WHERE sha256 = ?");
      for (const sha of plan.evict) reset.run(sha);
    });
    for (const sha of plan.evict) ctx.blobs.delete(sha);
    ctx.emit({ kind: 'blobs', sha256s: plan.evict });
  }
  return plan;
}

/** Forgets blobs no attachment references any more (an attachment tombstone or a purged item) and deletes their files; returns the digests removed. */
export function removeOrphanBlobs(ctx: ReplicaContext, candidates: Iterable<string>): string[] {
  const { db } = ctx;
  const removed: string[] = [];
  const referenced = db.prepare('SELECT 1 AS x FROM attachments WHERE sha256 = ? LIMIT 1');
  for (const sha of new Set(candidates)) {
    if (referenced.get(sha) !== undefined) continue;
    db.prepare('DELETE FROM blobs WHERE sha256 = ?').run(sha);
    ctx.blobs.delete(sha);
    removed.push(sha);
  }
  return removed;
}

export function setBudgetBytes(ctx: ReplicaContext, bytes: number): void {
  const checked = validateBudgetBytes(bytes);
  if (!checked.ok) throw new ReplicaError('invalid', checked.error);
  ctx.db.prepare('UPDATE replica_state SET budget_bytes = ? WHERE id = 1').run(checked.bytes);
  ctx.emit({ kind: 'state' });
}
