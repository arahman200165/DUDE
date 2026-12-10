import { isVaultItemType } from '@dude-devtools/savesphere/item';
import type { SqlConnection } from '../storage/sql';
import { DOC_PUSH_BATCH_BYTES, DOC_STATE_CEILING_BYTES, DOC_UPDATE_CEILING_BYTES } from './constants';
import type { ReplicaContext } from './context';
import { inTransaction, isoNow, itemRow } from './context';
import { ReplicaError } from './types';
import type { DerivedData, MaterializedDoc } from './types';

/**
 * Documents in the replica (PD-158, PD-161, PD-169). Android native code stores Yjs updates as OPAQUE bytes and never decodes one (the editor WebView applies them, PD-173):
 * - `doc_updates` is the Hub-numbered log (`seq` after `docs.base_seq`), `docs.snapshot` the Hub-supplied state at `base_seq` (a rebase replaces the log
 *   up to a snapshot) and `doc_pending` the local updates the Hub has not numbered yet (the document half of the outbox, in the order they were made).
 * - `materializeDoc` returns what the editor host applies, in order: snapshot, numbered log, then pending local updates. Applying an update twice is
 *   harmless, so the numbered copy of a pushed update re-entering through a pull needs no special case.
 * - Passages and wikilinks are computed by the WRITER and shipped with the update (a local edit) or supplied by the editor host after it applied remote
 *   updates (`replaceDerived`); `docs.derived_stale` says remote updates arrived that no one has re-derived yet.
 */

async function requireNote(c: SqlConnection, itemId: string): Promise<void> {
  const row = await itemRow(c, itemId);
  if (row === null) throw new ReplicaError('unknown-item', 'This item is not on this device.');
  if (isVaultItemType(row.type) || row.type !== 'note') throw new ReplicaError('not-a-note', 'Only a note has a document.');
}

async function ensureDoc(c: SqlConnection, ctx: ReplicaContext, itemId: string): Promise<void> {
  await c.run('INSERT OR IGNORE INTO docs(item_id, updated_at) VALUES(?, ?)', itemId, isoNow(ctx));
}

export const DERIVED_LIMITS = { passages: 10_000, links: 10_000, passageChars: 64 * 1024 } as const;

export interface LocalUpdateResult {
  opId: string;
  localId: number;
  duplicate: boolean;
}

/** Stores one local update (bytes the editor host produced) and queues it for the next push; `derived` replaces the item's passages and links in the same transaction. */
export async function appendLocalUpdate(ctx: ReplicaContext, itemId: string, bytes: Uint8Array, options: { opId?: string; derived?: DerivedData } = {}): Promise<LocalUpdateResult> {
  if (bytes.byteLength > DOC_UPDATE_CEILING_BYTES) throw new ReplicaError('update-too-large', 'One update is at most 256 KiB; split a large change into smaller transactions.');
  if (bytes.byteLength === 0) throw new ReplicaError('invalid', 'An update has bytes.');
  const result = await inTransaction(ctx, async (c) => {
    await requireNote(c, itemId);
    const opId = options.opId ?? ctx.newId();
    const existing = await c.first<{ item_id: string; local_id: number }>('SELECT item_id, local_id FROM doc_pending WHERE op_id = ?', opId);
    if (existing !== null) return { opId, localId: existing.local_id, duplicate: true };
    await ensureDoc(c, ctx, itemId);
    const next = (await c.first<{ n: number }>('SELECT COALESCE(MAX(local_id), 0) + 1 AS n FROM doc_pending WHERE item_id = ?', itemId))?.n ?? 1;
    await c.run('INSERT INTO doc_pending(item_id, local_id, op_id, bytes, created_at) VALUES(?, ?, ?, ?, ?)', itemId, next, opId, bytes, isoNow(ctx));
    await c.run('UPDATE docs SET updated_at = ? WHERE item_id = ?', isoNow(ctx), itemId);
    if (options.derived !== undefined) await writeDerived(c, ctx, itemId, options.derived);
    return { opId, localId: next, duplicate: false };
  });
  if (!result.duplicate) { ctx.emit({ kind: 'doc', itemId }); ctx.emit({ kind: 'outbox' }); }
  return result;
}

async function writeDerived(c: SqlConnection, ctx: ReplicaContext, itemId: string, derived: DerivedData): Promise<void> {
  if (derived.passages.length > DERIVED_LIMITS.passages || derived.links.length > DERIVED_LIMITS.links) throw new ReplicaError('limit', 'Too many passages or links for one document.');
  await c.run('DELETE FROM passages WHERE item_id = ?', itemId);
  for (const p of derived.passages) {
    if (typeof p.text !== 'string' || p.text.length > DERIVED_LIMITS.passageChars || p.text.length === 0) continue;
    await c.run('INSERT INTO passages(item_id, block_id, kind, text) VALUES(?, ?, ?, ?)', itemId, p.blockId, p.kind, p.text);
  }
  await c.run('DELETE FROM links WHERE from_item_id = ? AND local_derived = 1', itemId);
  const at = isoNow(ctx);
  for (const l of derived.links) {
    await c.run(
      `INSERT OR REPLACE INTO links(link_id, kind, source, from_item_id, from_block_id, to_item_id, to_block_id, target_text, label, created_at, local_derived)
       VALUES(?, 'wikilink', 'wikilink', ?, ?, ?, ?, NULL, ?, ?, 1)`,
      `local:${itemId}:${l.blockId}:${l.targetItemId}:${l.targetBlockId ?? ''}`, itemId, l.blockId, l.targetItemId, l.targetBlockId ?? null, l.label ?? null, at,
    );
  }
  await c.run('UPDATE docs SET derived_stale = 0 WHERE item_id = ?', itemId);
}

/** The editor host re-derived the item's passages and links after applying remote updates (or opening the document). */
export async function replaceDerived(ctx: ReplicaContext, itemId: string, derived: DerivedData): Promise<void> {
  await inTransaction(ctx, async (c) => {
    await requireNote(c, itemId);
    await writeDerived(c, ctx, itemId, derived);
  });
  ctx.emit({ kind: 'doc', itemId });
}

/** Notes whose log moved since anyone derived their passages. */
export async function staleDerivedDocs(c: SqlConnection): Promise<string[]> {
  return (await c.all<{ item_id: string }>('SELECT item_id FROM docs WHERE derived_stale = 1 ORDER BY item_id')).map((r) => r.item_id);
}

export interface PulledUpdate {
  seq: number;
  bytes: Uint8Array;
}
export interface PullApplyResult {
  appended: number;
  duplicates: number;
  /** The first update skipped ahead of the log: pull from `lastSeq` again, or rebase onto the Hub's snapshot. */
  gap: boolean;
  tooLarge: boolean;
  lastSeq: number;
}

/** Stores Hub-numbered updates in order. A repeat is ignored; a skipped number stops the batch as a gap. */
export async function applyPulledUpdates(ctx: ReplicaContext, itemId: string, updates: readonly PulledUpdate[], hubLastSeq?: number): Promise<PullApplyResult> {
  const result = await inTransaction(ctx, async (c) => {
    await requireNote(c, itemId);
    await ensureDoc(c, ctx, itemId);
    const doc = (await c.first<{ last_seq: number }>('SELECT last_seq FROM docs WHERE item_id = ?', itemId))!;
    let last = doc.last_seq;
    const out: PullApplyResult = { appended: 0, duplicates: 0, gap: false, tooLarge: false, lastSeq: last };
    for (const update of [...updates].sort((a, b) => a.seq - b.seq)) {
      if (update.seq <= last) { out.duplicates++; continue; }
      if (update.bytes.byteLength > DOC_UPDATE_CEILING_BYTES) { out.tooLarge = true; break; }
      if (update.seq !== last + 1) { out.gap = true; break; }
      await c.run('INSERT INTO doc_updates(item_id, seq, bytes) VALUES(?, ?, ?)', itemId, update.seq, update.bytes);
      last = update.seq;
      out.appended++;
    }
    out.lastSeq = last;
    await c.run(
      `UPDATE docs SET last_seq = ?, remote_seq = MAX(remote_seq, ?), derived_stale = CASE WHEN ? > 0 THEN 1 ELSE derived_stale END, last_error = NULL, updated_at = ? WHERE item_id = ?`,
      last, Math.max(last, hubLastSeq ?? 0), out.appended, isoNow(ctx), itemId,
    );
    return out;
  });
  if (result.appended > 0) ctx.emit({ kind: 'doc', itemId });
  return result;
}

/**
 * The rebase: replaces the log up to `seq` with the Hub's snapshot. Updates after `seq` and every pending local update stay; a snapshot older than
 * the current base is refused. A snapshot beyond the stored log (this device was far behind) leaves an empty log based at `seq`.
 */
export async function applyDocSnapshot(ctx: ReplicaContext, itemId: string, bytes: Uint8Array, seq: number): Promise<void> {
  if (bytes.byteLength > DOC_STATE_CEILING_BYTES) throw new ReplicaError('doc-too-large', 'A document state is at most 4 MiB.');
  await inTransaction(ctx, async (c) => {
    await requireNote(c, itemId);
    await ensureDoc(c, ctx, itemId);
    const doc = (await c.first<{ base_seq: number }>('SELECT base_seq FROM docs WHERE item_id = ?', itemId))!;
    if (seq < doc.base_seq) throw new ReplicaError('stale-snapshot', 'The snapshot is older than this device\'s base.');
    await c.run('DELETE FROM doc_updates WHERE item_id = ? AND seq <= ?', itemId, seq);
    const lastKept = (await c.first<{ s: number | null }>('SELECT MAX(seq) AS s FROM doc_updates WHERE item_id = ?', itemId))?.s ?? null;
    await c.run('UPDATE docs SET base_seq = ?, snapshot = ?, last_seq = ?, remote_seq = MAX(remote_seq, ?), derived_stale = 1, last_error = NULL, updated_at = ? WHERE item_id = ?',
      seq, bytes, Math.max(seq, lastKept ?? 0), seq, isoNow(ctx), itemId);
  });
  ctx.emit({ kind: 'doc', itemId });
}

export async function materializeDoc(ctx: ReplicaContext, itemId: string): Promise<MaterializedDoc | null> {
  return inTransaction(ctx, async (c) => {
    const doc = await c.first<{ base_seq: number; snapshot: Uint8Array | null; last_seq: number }>('SELECT base_seq, snapshot, last_seq FROM docs WHERE item_id = ?', itemId);
    if (doc === null) return null;
    return {
      itemId,
      snapshot: doc.snapshot,
      updates: await c.all<{ seq: number; bytes: Uint8Array }>('SELECT seq, bytes FROM doc_updates WHERE item_id = ? ORDER BY seq', itemId),
      pending: (await c.all<{ op_id: string; bytes: Uint8Array }>('SELECT op_id, bytes FROM doc_pending WHERE item_id = ? ORDER BY local_id', itemId)).map((r) => ({ opId: r.op_id, bytes: r.bytes })),
      baseSeq: doc.base_seq,
      lastSeq: doc.last_seq,
    };
  });
}

// ---- The document half of the outbox ----------------------------------------------------------------------------------------------------------

/** Items with local updates waiting for a push, oldest edit first. */
export async function itemsWithPendingDocs(c: SqlConnection): Promise<string[]> {
  return (await c.all<{ item_id: string }>("SELECT item_id FROM doc_pending WHERE state = 'pending' GROUP BY item_id ORDER BY MIN(created_at), item_id")).map((r) => r.item_id);
}

/** Claims the oldest pending updates of one document for a push: at most one 512 KiB batch (always at least one) and 128 updates. */
export async function claimDocUpdates(ctx: ReplicaContext, itemId: string, maxBytes = DOC_PUSH_BATCH_BYTES): Promise<Array<{ opId: string; bytes: Uint8Array }>> {
  return inTransaction(ctx, async (c) => {
    const rows = await c.all<{ op_id: string; bytes: Uint8Array }>("SELECT op_id, bytes FROM doc_pending WHERE item_id = ? AND state = 'pending' ORDER BY local_id LIMIT 128", itemId);
    const batch: Array<{ opId: string; bytes: Uint8Array }> = [];
    let total = 0;
    for (const r of rows) {
      if (batch.length > 0 && total + r.bytes.byteLength > maxBytes) break;
      batch.push({ opId: r.op_id, bytes: r.bytes });
      total += r.bytes.byteLength;
    }
    for (const b of batch) await c.run("UPDATE doc_pending SET state = 'inflight' WHERE op_id = ?", b.opId);
    return batch;
  });
}

export async function releaseDocUpdates(ctx: ReplicaContext, opIds: readonly string[]): Promise<void> {
  await inTransaction(ctx, async (c) => {
    for (const id of opIds) await c.run("UPDATE doc_pending SET state = 'pending' WHERE op_id = ? AND state = 'inflight'", id);
  });
}

/** The Hub numbered these updates: they leave the outbox (their numbered copies come back through a pull) and the document's remote number rises. */
export async function ackDocUpdates(ctx: ReplicaContext, itemId: string, opIds: readonly string[], hubLastSeq: number): Promise<void> {
  await inTransaction(ctx, async (c) => {
    for (const id of opIds) await c.run('DELETE FROM doc_pending WHERE op_id = ? AND item_id = ?', id, itemId);
    await c.run('UPDATE docs SET remote_seq = MAX(remote_seq, ?), last_error = NULL WHERE item_id = ?', hubLastSeq, itemId);
  });
  ctx.emit({ kind: 'outbox' });
}

/** The Hub refused these updates for good (too large, undecodable): they stay as `failed` (still part of what the editor shows) and are never resent. */
export async function failDocUpdates(ctx: ReplicaContext, itemId: string, opIds: readonly string[], reason: string): Promise<void> {
  await inTransaction(ctx, async (c) => {
    for (const id of opIds) await c.run("UPDATE doc_pending SET state = 'failed', reason = ? WHERE op_id = ? AND item_id = ?", reason.slice(0, 120), id, itemId);
    await c.run('UPDATE docs SET last_error = ? WHERE item_id = ?', reason.slice(0, 120), itemId);
  });
  ctx.emit({ kind: 'outbox' });
}

export async function setDocError(c: SqlConnection, itemId: string, message: string | null): Promise<void> {
  await c.run('UPDATE docs SET last_error = ? WHERE item_id = ?', message === null ? null : message.slice(0, 200), itemId);
}

// ---- What the driver should pull ----------------------------------------------------------------------------------------------------------------

export interface DocPullPlan {
  /** Documents the Hub has numbered updates for that this device lacks: pull after `afterSeq`. */
  pull: Array<{ itemId: string; afterSeq: number }>;
  /** Notes with no document row at all: fetch the Hub's state once. */
  snapshot: string[];
}

export async function planDocPulls(c: SqlConnection, limit = 200): Promise<DocPullPlan> {
  const pull = (await c.all<{ item_id: string; last_seq: number }>(
    "SELECT d.item_id, d.last_seq FROM docs d JOIN items i ON i.item_id = d.item_id WHERE d.remote_seq > d.last_seq AND i.sync_state != 'pending' ORDER BY d.updated_at, d.item_id LIMIT ?",
    limit,
  )).map((r) => ({ itemId: r.item_id, afterSeq: r.last_seq }));
  const snapshot = (await c.all<{ item_id: string }>(
    "SELECT i.item_id FROM items i LEFT JOIN docs d ON d.item_id = i.item_id WHERE i.type = 'note' AND i.sync_state = 'synced' AND d.item_id IS NULL ORDER BY i.created_at, i.item_id LIMIT ?",
    limit,
  )).map((r) => r.item_id);
  return { pull, snapshot };
}
