import { planEviction, validateBudgetBytes } from '@dude-devtools/savesphere/budget';
import type { EvictionPlan } from '@dude-devtools/savesphere/budget';
import type { SqlConnection } from '../storage/sql';
import type { ReplicaContext } from './context';
import { inTransaction, isoNow } from './context';
import { ReplicaError } from './types';
import type { ReplicaUsage } from './types';

/**
 * Attachment blobs in the Android replica (PD-171, PD-174), the same rules as the Agent. Only attachment bytes are ever evicted: metadata, documents, the update log
 * and both FTS indexes (all inside the SQLite file) count against the budget but are never removed. A blob is PINNED when any attachment that references it belongs
 * to a pinned item, or is the `original` of an item that is not in the trash (a File item's file never leaves the item, PD-156). Everything else is evicted least
 * recently used first by the portable planner. Files are removed through the `ReplicaBlobFiles` port after the metadata change commits.
 */

const PINNED_SQL = `EXISTS (
  SELECT 1 FROM attachments a JOIN items i ON i.item_id = a.item_id
  WHERE a.sha256 = b.sha256 AND (i.pinned = 1 OR (a.role = 'original' AND i.trashed_at IS NULL)))`;

export async function usage(c: SqlConnection, budgetBytes: number): Promise<ReplicaUsage> {
  const pages = await c.first<{ n: number; size: number }>('SELECT (SELECT page_count FROM pragma_page_count) AS n, (SELECT page_size FROM pragma_page_size) AS size');
  const databaseBytes = (pages?.n ?? 0) * (pages?.size ?? 0);
  const blobBytes = (await c.first<{ n: number }>("SELECT COALESCE(SUM(size), 0) AS n FROM blobs WHERE state = 'present'"))?.n ?? 0;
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
export async function planBlobFetches(ctx: ReplicaContext, budgetBytes: number): Promise<BlobFetchPlan> {
  const c = ctx.db;
  const rows = await c.all<{ sha256: string; size: number; pinned: number }>(`
      SELECT b.sha256 AS sha256, b.size AS size, ${PINNED_SQL} AS pinned, MAX(a.created_at) AS newest
      FROM blobs b JOIN attachments a ON a.sha256 = b.sha256 JOIN items i ON i.item_id = a.item_id
      WHERE b.state != 'present' AND a.trashed_at IS NULL AND i.trashed_at IS NULL
      GROUP BY b.sha256 ORDER BY pinned DESC, newest DESC, b.sha256`);
  const start = await usage(c, budgetBytes);
  let remaining = Math.max(0, budgetBytes - start.usedBytes);
  const fetch: BlobFetch[] = [];
  let skipped = 0;
  for (const row of rows) {
    if (row.size > remaining) { skipped++; continue; }
    remaining -= row.size;
    fetch.push({ sha256: row.sha256, size: row.size, pinned: row.pinned === 1, resumeFrom: await ctx.files.partialSize(row.sha256) });
  }
  return { fetch, skippedForBudget: skipped, remainingBytes: remaining };
}

export async function markBlobPresent(ctx: ReplicaContext, sha256: string): Promise<void> {
  await ctx.db.run("UPDATE blobs SET state = 'present', fetched_at = ?, last_access_at = ?, last_error = NULL WHERE sha256 = ?", isoNow(ctx), ctx.now().getTime(), sha256);
  ctx.emit({ kind: 'blobs', sha256s: [sha256] });
}

export async function markBlobFailed(ctx: ReplicaContext, sha256: string, message: string): Promise<void> {
  await ctx.db.run('UPDATE blobs SET last_error = ? WHERE sha256 = ?', message.slice(0, 300), sha256);
}

/** A use for the LRU (an attachment was opened or shared). A blob that is not on this device is not touched. */
export async function touchBlob(ctx: ReplicaContext, sha256: string): Promise<boolean> {
  const row = await ctx.db.first<{ state: string }>('SELECT state FROM blobs WHERE sha256 = ?', sha256);
  if (row === null || row.state !== 'present') return false;
  await ctx.db.run("UPDATE blobs SET last_access_at = ? WHERE sha256 = ? AND state = 'present'", ctx.now().getTime(), sha256);
  return true;
}

/** Evicts unpinned blobs, least recently used first, until usage fits the budget. Never touches metadata, documents or pinned blobs. */
export async function enforceBudget(ctx: ReplicaContext, budgetBytes: number): Promise<EvictionPlan> {
  const plan = await inTransaction(ctx, async (tx) => {
    const present = await tx.all<{ sha256: string; size: number; last_access_at: number; pinned: number }>(
      `SELECT b.sha256 AS sha256, b.size AS size, b.last_access_at AS last_access_at, ${PINNED_SQL} AS pinned FROM blobs b WHERE b.state = 'present'`,
    );
    const start = await usage(tx, budgetBytes);
    const evicting = planEviction({
      attachments: present.map((p) => ({ sha256: p.sha256, sizeBytes: p.size, pinned: p.pinned === 1, lastAccessedAt: p.last_access_at })),
      unevictableBytes: start.databaseBytes,
      budgetBytes,
    });
    for (const sha of evicting.evict) await tx.run("UPDATE blobs SET state = 'absent', last_access_at = 0 WHERE sha256 = ?", sha);
    return evicting;
  });
  if (plan.evict.length > 0) {
    for (const sha of plan.evict) await ctx.files.delete(sha);
    ctx.emit({ kind: 'blobs', sha256s: plan.evict });
  }
  return plan;
}

/** Forgets blobs no attachment references any more (an attachment tombstone or a purged item); returns the digests removed. The caller deletes their files after commit. */
export async function removeOrphanBlobs(c: SqlConnection, candidates: Iterable<string>): Promise<string[]> {
  const removed: string[] = [];
  for (const sha of new Set(candidates)) {
    if ((await c.first('SELECT 1 AS x FROM attachments WHERE sha256 = ? LIMIT 1', sha)) !== null) continue;
    await c.run('DELETE FROM blobs WHERE sha256 = ?', sha);
    removed.push(sha);
  }
  return removed;
}

export async function setBudgetBytes(ctx: ReplicaContext, bytes: number): Promise<void> {
  const checked = validateBudgetBytes(bytes);
  if (!checked.ok) throw new ReplicaError('invalid', checked.error);
  await ctx.db.run('UPDATE replica_state SET budget_bytes = ? WHERE id = 1', checked.bytes);
  ctx.emit({ kind: 'state' });
}
