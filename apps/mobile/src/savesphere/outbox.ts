import type { SaveSphereItemMeta, SaveSphereItemPatch, SaveSphereMetadataOp, SaveSphereMetadataOpEnvelope } from '@dude/contracts/hub';
import { SAVESPHERE_REPLICA_OPS_BODY_LIMIT, SAVESPHERE_REPLICA_OPS_MAX } from '@dude/contracts/hub';
import { COLLECTIONS_PER_ITEM_MAX, TAGS_PER_ITEM_MAX, TITLE_MAX_LENGTH } from '@dude/savesphere/limits';
import { isVaultItemType, normalizeTagName } from '@dude/savesphere/item';
import type { SqlConnection } from '../storage/sql';
import type { ReplicaContext } from './context';
import { hasLiveOps, inTransaction, isoNow, itemRow, readItem } from './context';
import { removeItem } from './feed';
import { ReplicaError } from './types';
import type { OpResultInput, OpState, OutboxSummary, ReplicaItem, ReplicaOp } from './types';

/**
 * Metadata edits and the outbox (PD-158, PD-159). A local edit commits an OPTIMISTIC row and its operation in one transaction; the operation
 * carries `basedOnRevision` (the Hub revision the row was last confirmed at) and, for an update, `base` (the Hub-confirmed metadata), so the Hub's
 * `merge3` can keep a removal. Lifecycle of an operation: `pending` -> `inflight` (claimed for a push; an interrupted claim is released again,
 * safely, because `opId` is the idempotency key) -> `acked` (applied, merged, unchanged or duplicate), `conflict` (the Hub settled it with a
 * `conflict-of` copy, or the item was deleted elsewhere and keeps the edit in the trash: PD-159 says nothing is lost, and the owner reviews it) or
 * `rejected` (a service rule refused it: nothing was written; the record stays until dismissed). The Hub's final truth for the row arrives through
 * the feed.
 */

const OP_LIMIT_BYTES = Math.floor(SAVESPHERE_REPLICA_OPS_BODY_LIMIT * 0.75);
const ACKED_KEEP = 100;

interface OpRow {
  op_id: string; ord: number; op_type: string; item_id: string | null; envelope: string; state: OpState; status: string | null; conflict_copy_id: string | null;
  deleted_edit: number; applied_seq: number | null; reason: string | null; message: string | null; created_at: string; updated_at: string;
}

const toOp = (r: OpRow): ReplicaOp => ({
  opId: r.op_id, order: r.ord, type: r.op_type, itemId: r.item_id, envelope: JSON.parse(r.envelope) as SaveSphereMetadataOpEnvelope, state: r.state, status: r.status,
  conflictCopyId: r.conflict_copy_id, deletedEdit: r.deleted_edit === 1, appliedSeq: r.applied_seq, reason: r.reason, message: r.message, createdAt: r.created_at, updatedAt: r.updated_at,
});

const invalid = (message: string): ReplicaError => new ReplicaError('invalid', message);

async function enqueue(c: SqlConnection, ctx: ReplicaContext, op: SaveSphereMetadataOp, itemId: string | null): Promise<string> {
  const next = ((await c.first<{ n: number }>('SELECT COALESCE(MAX(ord), 0) + 1 AS n FROM outbox_ops'))?.n) ?? 1;
  const opId = ctx.newId();
  const at = isoNow(ctx);
  const envelope: SaveSphereMetadataOpEnvelope = { opId, at, op };
  await c.run('INSERT INTO outbox_ops(op_id, ord, op_type, item_id, envelope, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?)', opId, next, op.type, itemId, JSON.stringify(envelope), at, at);
  return opId;
}

function normalizeTags(tags: readonly string[]): string[] {
  const out = new Set<string>();
  for (const raw of tags) {
    const name = normalizeTagName(raw);
    if (name === null) throw invalid(`"${raw}" is not a usable tag name.`);
    out.add(name);
  }
  if (out.size > TAGS_PER_ITEM_MAX) throw new ReplicaError('limit', `An item holds at most ${TAGS_PER_ITEM_MAX} tags.`);
  return [...out].sort();
}

function checkTitle(title: string): void {
  if (title.length > TITLE_MAX_LENGTH) throw new ReplicaError('limit', `A title is at most ${TITLE_MAX_LENGTH} characters.`);
}

function checkCollections(ids: readonly string[]): string[] {
  const out = [...new Set(ids)].sort();
  if (out.length > COLLECTIONS_PER_ITEM_MAX) throw new ReplicaError('limit', `An item belongs to at most ${COLLECTIONS_PER_ITEM_MAX} collections.`);
  return out;
}

async function writeSets(c: SqlConnection, itemId: string, patch: { tags?: readonly string[]; collectionIds?: readonly string[] }): Promise<void> {
  if (patch.tags !== undefined) {
    await c.run('DELETE FROM item_tags WHERE item_id = ?', itemId);
    for (const name of patch.tags) await c.run('INSERT OR IGNORE INTO item_tags(item_id, name) VALUES(?, ?)', itemId, name);
  }
  if (patch.collectionIds !== undefined) {
    await c.run('DELETE FROM item_collections WHERE item_id = ?', itemId);
    for (const id of patch.collectionIds) await c.run('INSERT OR IGNORE INTO item_collections(item_id, collection_id) VALUES(?, ?)', itemId, id);
  }
}

export interface CreateItemInput {
  id?: string;
  /** Only `note` can be created on a device (a file needs an upload); a vault type is always refused. */
  type: string;
  title?: string;
  pinned?: boolean;
  archived?: boolean;
  tags?: readonly string[];
  collectionIds?: readonly string[];
}

export async function createItem(ctx: ReplicaContext, input: CreateItemInput): Promise<ReplicaItem> {
  if (isVaultItemType(input.type)) throw new ReplicaError('vault-type', 'Vault items are never stored on a replica.');
  if (input.type !== 'note') throw invalid('Only a note can be created on this device; a file item needs an upload on the Hub.');
  const title = input.title ?? '';
  checkTitle(title);
  const tags = normalizeTags(input.tags ?? []);
  const collectionIds = checkCollections(input.collectionIds ?? []);
  const id = input.id ?? ctx.newId();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw invalid('The item id has an unusable shape.');
  const at = isoNow(ctx);
  const created = await inTransaction(ctx, async (c) => {
    if (await itemRow(c, id) !== null) throw invalid('An item with this id already exists.');
    await c.run(
      `INSERT INTO items(item_id, type, title, pinned, archived, revision, created_at, updated_at, sync_state) VALUES(?, 'note', ?, ?, ?, 1, ?, ?, 'pending')`,
      id, title, +(input.pinned ?? false), +(input.archived ?? false), at, at,
    );
    await writeSets(c, id, { tags, collectionIds });
    await enqueue(c, ctx, { type: 'item.create', id, itemType: 'note', title, pinned: input.pinned ?? false, archived: input.archived ?? false, tags, collectionIds }, id);
    return (await readItem(c, id)) as ReplicaItem;
  });
  ctx.emit({ kind: 'items', itemIds: [id] });
  ctx.emit({ kind: 'outbox' });
  return created;
}

function metaOfRow(item: ReplicaItem): SaveSphereItemMeta {
  return { type: item.type, title: item.title, pinned: item.pinned, archived: item.archived, needsReview: item.needsReview, trashedAt: item.trashedAt, collectionIds: item.collectionIds, tags: item.tags };
}

const sameSet = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** The newest op of an item, when it is still unsent: an edit can be folded into it. */
async function foldTarget(c: SqlConnection, itemId: string, type: 'item.create' | 'item.update'): Promise<OpRow | undefined> {
  const last = await c.first<OpRow>("SELECT * FROM outbox_ops WHERE item_id = ? AND state IN ('pending', 'inflight') ORDER BY ord DESC LIMIT 1", itemId);
  return last !== null && last.state === 'pending' && last.op_type === type ? last : undefined;
}

export async function editItem(ctx: ReplicaContext, itemId: string, patch: SaveSphereItemPatch): Promise<ReplicaItem> {
  const result = await inTransaction(ctx, async (c) => {
    const before = await readItem(c, itemId);
    if (before === null) throw new ReplicaError('unknown-item', 'This item is not on this device.');
    const next: { title?: string; pinned?: boolean; archived?: boolean; tags?: string[]; collectionIds?: string[] } = {};
    if (patch.title !== undefined && patch.title !== before.title) { checkTitle(patch.title); next.title = patch.title; }
    if (patch.pinned !== undefined && patch.pinned !== before.pinned) next.pinned = patch.pinned;
    if (patch.archived !== undefined && patch.archived !== before.archived) next.archived = patch.archived;
    if (patch.tags !== undefined) { const tags = normalizeTags(patch.tags); if (!sameSet(tags, before.tags)) next.tags = tags; }
    if (patch.collectionIds !== undefined) { const ids = checkCollections(patch.collectionIds); if (!sameSet(ids, before.collectionIds)) next.collectionIds = ids; }
    if (Object.keys(next).length === 0) return { item: before, changed: false };
    const at = isoNow(ctx);
    await c.run("UPDATE items SET title = COALESCE(?, title), pinned = COALESCE(?, pinned), archived = COALESCE(?, archived), updated_at = ?, sync_state = CASE WHEN sync_state = 'failed' THEN 'failed' ELSE 'pending' END WHERE item_id = ?",
      next.title ?? null, next.pinned === undefined ? null : +next.pinned, next.archived === undefined ? null : +next.archived, at, itemId);
    await writeSets(c, itemId, next);
    const create = await foldTarget(c, itemId, 'item.create');
    if (create !== undefined) {
      const envelope = JSON.parse(create.envelope) as SaveSphereMetadataOpEnvelope;
      envelope.op = { ...envelope.op, ...next } as SaveSphereMetadataOp;
      await c.run('UPDATE outbox_ops SET envelope = ?, updated_at = ? WHERE op_id = ?', JSON.stringify(envelope), at, create.op_id);
    } else {
      const row = (await itemRow(c, itemId))!;
      if (row.base_json === null) await c.run('UPDATE items SET base_json = ? WHERE item_id = ?', JSON.stringify(metaOfRow(before)), itemId);
      const fold = await foldTarget(c, itemId, 'item.update');
      const envelope = fold === undefined ? undefined : JSON.parse(fold.envelope) as SaveSphereMetadataOpEnvelope;
      if (fold !== undefined && envelope !== undefined && envelope.op.type === 'item.update') {
        envelope.op = { ...envelope.op, patch: { ...envelope.op.patch, ...next } };
        await c.run('UPDATE outbox_ops SET envelope = ?, updated_at = ? WHERE op_id = ?', JSON.stringify(envelope), at, fold.op_id);
      } else {
        const base = JSON.parse((await itemRow(c, itemId) as { base_json: string }).base_json) as SaveSphereItemMeta;
        await enqueue(c, ctx, { type: 'item.update', id: itemId, basedOnRevision: Math.max(1, row.revision), patch: next, base }, itemId);
      }
    }
    return { item: (await readItem(c, itemId)) as ReplicaItem, changed: true };
  });
  if (result.changed) { ctx.emit({ kind: 'items', itemIds: [itemId] }); ctx.emit({ kind: 'outbox' }); }
  return result.item;
}

async function setTrashed(ctx: ReplicaContext, itemId: string, trashed: boolean): Promise<ReplicaItem> {
  const result = await inTransaction(ctx, async (c) => {
    const before = await readItem(c, itemId);
    if (before === null) throw new ReplicaError('unknown-item', 'This item is not on this device.');
    if ((before.trashedAt !== null) === trashed) return { item: before, changed: false };
    const at = isoNow(ctx);
    const row = (await itemRow(c, itemId))!;
    if (row.base_json === null) await c.run('UPDATE items SET base_json = ? WHERE item_id = ?', JSON.stringify(metaOfRow(before)), itemId);
    await c.run("UPDATE items SET trashed_at = ?, updated_at = ?, sync_state = CASE WHEN sync_state = 'failed' THEN 'failed' ELSE 'pending' END WHERE item_id = ?", trashed ? at : null, at, itemId);
    await enqueue(c, ctx, { type: trashed ? 'item.trash' : 'item.restore', id: itemId }, itemId);
    return { item: (await readItem(c, itemId)) as ReplicaItem, changed: true };
  });
  if (result.changed) { ctx.emit({ kind: 'items', itemIds: [itemId] }); ctx.emit({ kind: 'outbox' }); }
  return result.item;
}

export const trashItem = (ctx: ReplicaContext, itemId: string): Promise<ReplicaItem> => setTrashed(ctx, itemId, true);
export const restoreItem = (ctx: ReplicaContext, itemId: string): Promise<ReplicaItem> => setTrashed(ctx, itemId, false);

/** Queues a metadata operation that has no optimistic row here (collections, membership, tags, links); its result arrives through the feed. */
export async function queueOp(ctx: ReplicaContext, op: SaveSphereMetadataOp): Promise<string> {
  if (op.type === 'item.create' && (isVaultItemType(op.itemType) || op.itemType !== 'note')) {
    throw isVaultItemType(op.itemType) ? new ReplicaError('vault-type', 'Vault items are never stored on a replica.') : invalid('Only a note can be created on this device.');
  }
  if (op.type === 'item.create' || op.type === 'item.update' || op.type === 'item.trash' || op.type === 'item.restore') {
    throw invalid('Item operations go through createItem, editItem, trashItem and restoreItem.');
  }
  const itemId = 'itemId' in op ? op.itemId : null;
  const opId = await inTransaction(ctx, (c) => enqueue(c, ctx, op, itemId));
  ctx.emit({ kind: 'outbox' });
  return opId;
}

/** Releases claims left by an interrupted push (the operations are resent; the Hub applies each `opId` once). */
export async function recoverInflight(ctx: ReplicaContext): Promise<number> {
  return inTransaction(ctx, async (c) => {
    const ops = (await c.first<{ n: number }>("SELECT COUNT(*) AS n FROM outbox_ops WHERE state = 'inflight'"))?.n ?? 0;
    const docs = (await c.first<{ n: number }>("SELECT COUNT(*) AS n FROM doc_pending WHERE state = 'inflight'"))?.n ?? 0;
    await c.run("UPDATE outbox_ops SET state = 'pending', updated_at = ? WHERE state = 'inflight'", isoNow(ctx));
    await c.run("UPDATE doc_pending SET state = 'pending' WHERE state = 'inflight'");
    return ops + docs;
  });
}

/** Claims the oldest pending operations for one push: at most 100 and about 384 KiB of JSON, in order (at least one). */
export async function claimOps(ctx: ReplicaContext, maxOps = SAVESPHERE_REPLICA_OPS_MAX): Promise<SaveSphereMetadataOpEnvelope[]> {
  return inTransaction(ctx, async (c) => {
    const rows = await c.all<OpRow>("SELECT * FROM outbox_ops WHERE state = 'pending' ORDER BY ord LIMIT ?", Math.min(maxOps, SAVESPHERE_REPLICA_OPS_MAX));
    const taken: OpRow[] = [];
    let bytes = 0;
    for (const row of rows) {
      if (taken.length > 0 && bytes + row.envelope.length > OP_LIMIT_BYTES) break;
      taken.push(row);
      bytes += row.envelope.length;
    }
    const at = isoNow(ctx);
    for (const row of taken) await c.run("UPDATE outbox_ops SET state = 'inflight', updated_at = ? WHERE op_id = ?", at, row.op_id);
    return taken.map((r) => JSON.parse(r.envelope) as SaveSphereMetadataOpEnvelope);
  });
}

/** Puts claimed operations back (the push failed before the Hub answered). */
export async function releaseOps(ctx: ReplicaContext, opIds: readonly string[]): Promise<void> {
  await inTransaction(ctx, async (c) => {
    for (const id of opIds) await c.run("UPDATE outbox_ops SET state = 'pending', updated_at = ? WHERE op_id = ? AND state = 'inflight'", isoNow(ctx), id);
  });
}

export interface ApplyOpResultsSummary {
  applied: number;
  duplicates: number;
  conflicts: number;
  rejected: number;
  unknown: number;
  conflictCopyIds: string[];
  itemIds: string[];
}

async function revertOptimistic(c: SqlConnection, itemId: string): Promise<void> {
  const row = await itemRow(c, itemId);
  if (row === null || row.base_json === null) return;
  const base = JSON.parse(row.base_json) as SaveSphereItemMeta;
  await c.run("UPDATE items SET title = ?, pinned = ?, archived = ?, trashed_at = ?, sync_state = 'synced', base_json = NULL WHERE item_id = ?", base.title, +base.pinned, +base.archived, base.trashedAt, itemId);
  await writeSets(c, itemId, { tags: base.tags, collectionIds: base.collectionIds });
}

/** Records the Hub's answer for pushed operations: results are matched by `opId`, anything the replica does not know is counted and ignored. */
export async function applyOpResults(ctx: ReplicaContext, results: readonly OpResultInput[]): Promise<ApplyOpResultsSummary> {
  const summary: ApplyOpResultsSummary = { applied: 0, duplicates: 0, conflicts: 0, rejected: 0, unknown: 0, conflictCopyIds: [], itemIds: [] };
  await inTransaction(ctx, async (c) => {
    const touched = new Set<string>();
    const at = isoNow(ctx);
    for (const result of results) {
      const row = await c.first<OpRow>('SELECT * FROM outbox_ops WHERE op_id = ?', result.opId);
      if (row === null) { summary.unknown++; continue; }
      if (row.state === 'acked' || row.state === 'conflict' || row.state === 'rejected') continue;
      if (result.status === 'applied') {
        const outcome = result.outcome;
        const conflict = outcome.status === 'conflict-copied' || outcome.deletedEdit === true;
        await c.run('UPDATE outbox_ops SET state = ?, status = ?, conflict_copy_id = ?, deleted_edit = ?, applied_seq = ?, updated_at = ? WHERE op_id = ?',
          conflict ? 'conflict' : 'acked', outcome.status ?? 'applied', outcome.conflictCopyId ?? null, outcome.deletedEdit === true ? 1 : 0, result.appliedSeq, at, row.op_id);
        if (conflict) summary.conflicts++; else summary.applied++;
        if (outcome.conflictCopyId !== undefined) summary.conflictCopyIds.push(outcome.conflictCopyId);
      } else if (result.status === 'duplicate') {
        await c.run("UPDATE outbox_ops SET state = 'acked', status = 'duplicate', applied_seq = ?, updated_at = ? WHERE op_id = ?", result.appliedSeq, at, row.op_id);
        summary.duplicates++;
      } else {
        await c.run("UPDATE outbox_ops SET state = 'rejected', reason = ?, message = ?, updated_at = ? WHERE op_id = ?", result.reason, result.message.slice(0, 300), at, row.op_id);
        summary.rejected++;
        if (row.item_id !== null) {
          // The refused edit leaves the optimistic row (nothing else is queued): the record stays in the outbox until dismissed. A refused create keeps its row, flagged failed.
          if (row.op_type === 'item.create') await c.run("UPDATE items SET sync_state = 'failed' WHERE item_id = ?", row.item_id);
          else if (!await hasLiveOps(c, row.item_id)) await revertOptimistic(c, row.item_id);
        }
      }
      if (row.item_id !== null) touched.add(row.item_id);
    }
    for (const itemId of touched) {
      const row = await itemRow(c, itemId);
      if (row === null || row.sync_state === 'failed') continue;
      if (!await hasLiveOps(c, itemId)) await c.run("UPDATE items SET sync_state = 'synced', base_json = NULL WHERE item_id = ?", itemId);
    }
    summary.itemIds.push(...touched);
    // Acknowledged records are history: keep the newest ones for the "what happened" list.
    await c.run("DELETE FROM outbox_ops WHERE state = 'acked' AND ord NOT IN (SELECT ord FROM outbox_ops WHERE state = 'acked' ORDER BY ord DESC LIMIT ?)", ACKED_KEEP);
  });
  if (summary.itemIds.length > 0) ctx.emit({ kind: 'items', itemIds: summary.itemIds });
  ctx.emit({ kind: 'outbox' });
  return summary;
}

export async function listOps(ctx: ReplicaContext, states?: readonly OpState[]): Promise<ReplicaOp[]> {
  const rows = states === undefined || states.length === 0
    ? await ctx.db.all<OpRow>('SELECT * FROM outbox_ops ORDER BY ord')
    : await ctx.db.all<OpRow>(`SELECT * FROM outbox_ops WHERE state IN (${states.map(() => '?').join(', ')}) ORDER BY ord`, ...states);
  return rows.map(toOp);
}

/** Removes a `conflict` or `rejected` record after the owner has seen it. A refused create takes its local item (and any local document edits) with it. */
export async function dismissOp(ctx: ReplicaContext, opId: string): Promise<boolean> {
  let removedBlobs: string[] = [];
  const row = await inTransaction(ctx, async (c) => {
    const found = await c.first<OpRow>('SELECT * FROM outbox_ops WHERE op_id = ?', opId);
    if (found === null) return null;
    if (found.state !== 'conflict' && found.state !== 'rejected' && found.state !== 'acked') throw new ReplicaError('invalid', 'Only a finished operation can be dismissed.');
    await c.run('DELETE FROM outbox_ops WHERE op_id = ?', opId);
    if (found.state === 'rejected' && found.op_type === 'item.create' && found.item_id !== null) {
      await c.run('DELETE FROM outbox_ops WHERE item_id = ?', found.item_id);
      removedBlobs = await removeItem(c, ctx, found.item_id);
    }
    return found;
  });
  if (row === null) return false;
  for (const sha of removedBlobs) await ctx.files.delete(sha);
  ctx.emit({ kind: 'outbox' });
  if (row.item_id !== null) ctx.emit({ kind: 'items', itemIds: [row.item_id] });
  return true;
}

export async function outboxSummary(c: SqlConnection): Promise<OutboxSummary> {
  const ops: Record<OpState, number> = { pending: 0, inflight: 0, acked: 0, conflict: 0, rejected: 0 };
  for (const r of await c.all<{ state: OpState; n: number }>('SELECT state, COUNT(*) AS n FROM outbox_ops GROUP BY state')) ops[r.state] = r.n;
  const docUpdates = { pending: 0, inflight: 0, failed: 0 };
  for (const r of await c.all<{ state: 'pending' | 'inflight' | 'failed'; n: number }>('SELECT state, COUNT(*) AS n FROM doc_pending GROUP BY state')) docUpdates[r.state] = r.n;
  return { ops, docUpdates };
}

export async function hasPendingChanges(c: SqlConnection): Promise<boolean> {
  const s = await outboxSummary(c);
  return s.ops.pending + s.ops.inflight + s.docUpdates.pending + s.docUpdates.inflight + s.docUpdates.failed > 0;
}
