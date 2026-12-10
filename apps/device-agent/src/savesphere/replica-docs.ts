import { allRows, getRow, transaction } from '@dude-devtools/sqlite-store';
import { isVaultItemType } from '@dude-devtools/savesphere';
import { DOC_PUSH_BATCH_BYTES, DOC_STATE_CEILING_BYTES, DOC_UPDATE_CEILING_BYTES } from './ceilings.js';
import type { ReplicaContext } from './replica-context.js';
import { isoNow, itemRow } from './replica-context.js';
import { ReplicaError } from './replica-types.js';
import type { DerivedData, MaterializedDoc } from './replica-types.js';

/**
 * Documents in the replica (PD-158, PD-161, PD-169). The Agent stores Yjs updates as OPAQUE bytes and never decodes one:
 * - `doc_updates` is the Hub-numbered log (`seq` after `docs.base_seq`), `docs.snapshot` the Hub-supplied state at `base_seq` (a rebase replaces the log
 *   up to a snapshot) and `doc_pending` the local updates the Hub has not numbered yet (the document half of the outbox, in the order they were made).
 * - `materializeDoc` returns what the renderer applies, in order: snapshot, numbered log, then pending local updates. Applying an update twice is
 *   harmless, so the numbered copy of a pushed update re-entering through a pull needs no special case.
 * - Passages and wikilinks are computed by the WRITER and shipped with the update (a local edit) or supplied by the renderer after it applied remote
 *   updates (`replaceDerived`); `docs.derived_stale` says remote updates arrived that no one has re-derived yet.
 */

function requireNote(ctx: ReplicaContext, itemId: string): void {
  const row = itemRow(ctx.db, itemId);
  if (row === undefined) throw new ReplicaError('unknown-item', 'This item is not on this device.');
  if (isVaultItemType(row.type) || (row.type !== 'note' && row.type !== 'bookmark')) throw new ReplicaError('not-a-note', 'Only a note or a bookmark has a document.');
}

function ensureDoc(ctx: ReplicaContext, itemId: string): void {
  ctx.db.prepare('INSERT OR IGNORE INTO docs(item_id, updated_at) VALUES(?, ?)').run(itemId, isoNow(ctx));
}

export const DERIVED_LIMITS = { passages: 10_000, links: 10_000, passageChars: 64 * 1024 } as const;

export interface LocalUpdateResult {
  opId: string;
  localId: number;
  duplicate: boolean;
}

/** Stores one local update (bytes the renderer produced) and queues it for the next push; `derived` replaces the item's passages and links in the same transaction. */
export function appendLocalUpdate(ctx: ReplicaContext, itemId: string, bytes: Uint8Array, options: { opId?: string; derived?: DerivedData } = {}): LocalUpdateResult {
  const { db } = ctx;
  requireNote(ctx, itemId);
  if (bytes.byteLength > DOC_UPDATE_CEILING_BYTES) throw new ReplicaError('update-too-large', 'One update is at most 256 KiB; split a large change into smaller transactions.');
  if (bytes.byteLength === 0) throw new ReplicaError('invalid', 'An update has bytes.');
  const opId = options.opId ?? ctx.newId();
  const existing = getRow<{ item_id: string; local_id: number }>(db.prepare('SELECT item_id, local_id FROM doc_pending WHERE op_id = ?'), opId);
  if (existing !== undefined) return { opId, localId: existing.local_id, duplicate: true };
  const localId = transaction(db, () => {
    ensureDoc(ctx, itemId);
    const next = getRow<{ n: number }>(db.prepare('SELECT COALESCE(MAX(local_id), 0) + 1 AS n FROM doc_pending WHERE item_id = ?'), itemId)?.n ?? 1;
    db.prepare('INSERT INTO doc_pending(item_id, local_id, op_id, bytes, created_at) VALUES(?, ?, ?, ?, ?)').run(itemId, next, opId, bytes, isoNow(ctx));
    db.prepare('UPDATE docs SET updated_at = ? WHERE item_id = ?').run(isoNow(ctx), itemId);
    if (options.derived !== undefined) writeDerived(ctx, itemId, options.derived);
    return next;
  });
  ctx.emit({ kind: 'doc', itemId });
  ctx.emit({ kind: 'outbox' });
  return { opId, localId, duplicate: false };
}

function writeDerived(ctx: ReplicaContext, itemId: string, derived: DerivedData): void {
  const { db } = ctx;
  if (derived.passages.length > DERIVED_LIMITS.passages || derived.links.length > DERIVED_LIMITS.links) throw new ReplicaError('limit', 'Too many passages or links for one document.');
  db.prepare('DELETE FROM passages WHERE item_id = ?').run(itemId);
  const insert = db.prepare('INSERT INTO passages(item_id, block_id, kind, text) VALUES(?, ?, ?, ?)');
  for (const p of derived.passages) {
    if (typeof p.text !== 'string' || p.text.length > DERIVED_LIMITS.passageChars || p.text.length === 0) continue;
    insert.run(itemId, p.blockId, p.kind, p.text);
  }
  db.prepare('DELETE FROM links WHERE from_item_id = ? AND local_derived = 1').run(itemId);
  const link = db.prepare(
    `INSERT OR REPLACE INTO links(link_id, kind, source, from_item_id, from_block_id, to_item_id, to_block_id, target_text, label, created_at, local_derived)
     VALUES(?, 'wikilink', 'wikilink', ?, ?, ?, ?, NULL, ?, ?, 1)`,
  );
  const at = isoNow(ctx);
  for (const l of derived.links) link.run(`local:${itemId}:${l.blockId}:${l.targetItemId}:${l.targetBlockId ?? ''}`, itemId, l.blockId, l.targetItemId, l.targetBlockId ?? null, l.label ?? null, at);
  db.prepare('UPDATE docs SET derived_stale = 0 WHERE item_id = ?').run(itemId);
}

/** The renderer re-derived the item's passages and links after applying remote updates (or opening the document). */
export function replaceDerived(ctx: ReplicaContext, itemId: string, derived: DerivedData): void {
  requireNote(ctx, itemId);
  transaction(ctx.db, () => writeDerived(ctx, itemId, derived));
  ctx.emit({ kind: 'doc', itemId });
}

/** Notes whose log moved since anyone derived their passages. */
export function staleDerivedDocs(ctx: ReplicaContext): string[] {
  return allRows<{ item_id: string }>(ctx.db.prepare('SELECT item_id FROM docs WHERE derived_stale = 1 ORDER BY item_id')).map((r) => r.item_id);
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
export function applyPulledUpdates(ctx: ReplicaContext, itemId: string, updates: readonly PulledUpdate[], hubLastSeq?: number): PullApplyResult {
  const { db } = ctx;
  requireNote(ctx, itemId);
  const result = transaction(db, () => {
    ensureDoc(ctx, itemId);
    const doc = getRow<{ last_seq: number }>(db.prepare('SELECT last_seq FROM docs WHERE item_id = ?'), itemId)!;
    let last = doc.last_seq;
    const out: PullApplyResult = { appended: 0, duplicates: 0, gap: false, tooLarge: false, lastSeq: last };
    const insert = db.prepare('INSERT INTO doc_updates(item_id, seq, bytes) VALUES(?, ?, ?)');
    for (const update of [...updates].sort((a, b) => a.seq - b.seq)) {
      if (update.seq <= last) { out.duplicates++; continue; }
      if (update.bytes.byteLength > DOC_UPDATE_CEILING_BYTES) { out.tooLarge = true; break; }
      if (update.seq !== last + 1) { out.gap = true; break; }
      insert.run(itemId, update.seq, update.bytes);
      last = update.seq;
      out.appended++;
    }
    out.lastSeq = last;
    db.prepare(
      `UPDATE docs SET last_seq = ?, remote_seq = MAX(remote_seq, ?), derived_stale = CASE WHEN ? > 0 THEN 1 ELSE derived_stale END, last_error = NULL, updated_at = ? WHERE item_id = ?`,
    ).run(last, Math.max(last, hubLastSeq ?? 0), out.appended, isoNow(ctx), itemId);
    return out;
  });
  if (result.appended > 0) ctx.emit({ kind: 'doc', itemId });
  return result;
}

/**
 * The rebase: replaces the log up to `seq` with the Hub's snapshot. Updates after `seq` and every pending local update stay; a snapshot older than
 * the current base is refused. A snapshot beyond the stored log (this device was far behind) leaves an empty log based at `seq`.
 */
export function applyDocSnapshot(ctx: ReplicaContext, itemId: string, bytes: Uint8Array, seq: number): void {
  const { db } = ctx;
  requireNote(ctx, itemId);
  if (bytes.byteLength > DOC_STATE_CEILING_BYTES) throw new ReplicaError('doc-too-large', 'A document state is at most 4 MiB.');
  transaction(db, () => {
    ensureDoc(ctx, itemId);
    const doc = getRow<{ base_seq: number; snapshot: Uint8Array | null }>(db.prepare('SELECT base_seq, snapshot FROM docs WHERE item_id = ?'), itemId)!;
    if (seq < doc.base_seq) throw new ReplicaError('stale-snapshot', 'The snapshot is older than this device\'s base.');
    db.prepare('DELETE FROM doc_updates WHERE item_id = ? AND seq <= ?').run(itemId, seq);
    const lastKept = getRow<{ s: number | null }>(db.prepare('SELECT MAX(seq) AS s FROM doc_updates WHERE item_id = ?'), itemId)?.s ?? null;
    db.prepare('UPDATE docs SET base_seq = ?, snapshot = ?, last_seq = ?, remote_seq = MAX(remote_seq, ?), derived_stale = 1, last_error = NULL, updated_at = ? WHERE item_id = ?')
      .run(seq, bytes, Math.max(seq, lastKept ?? 0), seq, isoNow(ctx), itemId);
  });
  ctx.emit({ kind: 'doc', itemId });
}

export function materializeDoc(ctx: ReplicaContext, itemId: string): MaterializedDoc | null {
  const { db } = ctx;
  const doc = getRow<{ base_seq: number; snapshot: Uint8Array | null; last_seq: number }>(db.prepare('SELECT base_seq, snapshot, last_seq FROM docs WHERE item_id = ?'), itemId);
  if (doc === undefined) return null;
  return {
    itemId,
    snapshot: doc.snapshot,
    updates: allRows<{ seq: number; bytes: Uint8Array }>(db.prepare('SELECT seq, bytes FROM doc_updates WHERE item_id = ? ORDER BY seq'), itemId),
    pending: allRows<{ op_id: string; bytes: Uint8Array }>(db.prepare('SELECT op_id, bytes FROM doc_pending WHERE item_id = ? ORDER BY local_id'), itemId).map((r) => ({ opId: r.op_id, bytes: r.bytes })),
    baseSeq: doc.base_seq,
    lastSeq: doc.last_seq,
  };
}

// ---- The document half of the outbox ----------------------------------------------------------------------------------------------------------

/** Items with local updates waiting for a push, oldest edit first. */
export function itemsWithPendingDocs(ctx: ReplicaContext): string[] {
  return allRows<{ item_id: string }>(ctx.db.prepare("SELECT item_id FROM doc_pending WHERE state = 'pending' GROUP BY item_id ORDER BY MIN(created_at), item_id")).map((r) => r.item_id);
}

/** Claims the oldest pending updates of one document for a push: at most one 512 KiB batch (always at least one) and 128 updates. */
export function claimDocUpdates(ctx: ReplicaContext, itemId: string, maxBytes = DOC_PUSH_BATCH_BYTES): Array<{ opId: string; bytes: Uint8Array }> {
  const { db } = ctx;
  return transaction(db, () => {
    const rows = allRows<{ op_id: string; bytes: Uint8Array }>(db.prepare("SELECT op_id, bytes FROM doc_pending WHERE item_id = ? AND state = 'pending' ORDER BY local_id LIMIT 128"), itemId);
    const batch: Array<{ opId: string; bytes: Uint8Array }> = [];
    let total = 0;
    for (const r of rows) {
      if (batch.length > 0 && total + r.bytes.byteLength > maxBytes) break;
      batch.push({ opId: r.op_id, bytes: r.bytes });
      total += r.bytes.byteLength;
    }
    const mark = db.prepare("UPDATE doc_pending SET state = 'inflight' WHERE op_id = ?");
    for (const b of batch) mark.run(b.opId);
    return batch;
  });
}

export function releaseDocUpdates(ctx: ReplicaContext, opIds: readonly string[]): void {
  const stmt = ctx.db.prepare("UPDATE doc_pending SET state = 'pending' WHERE op_id = ? AND state = 'inflight'");
  for (const id of opIds) stmt.run(id);
}

/** The Hub numbered these updates: they leave the outbox (their numbered copies come back through a pull) and the document's remote number rises. */
export function ackDocUpdates(ctx: ReplicaContext, itemId: string, opIds: readonly string[], hubLastSeq: number): void {
  const { db } = ctx;
  transaction(db, () => {
    const del = db.prepare('DELETE FROM doc_pending WHERE op_id = ? AND item_id = ?');
    for (const id of opIds) del.run(id, itemId);
    db.prepare('UPDATE docs SET remote_seq = MAX(remote_seq, ?), last_error = NULL WHERE item_id = ?').run(hubLastSeq, itemId);
  });
  ctx.emit({ kind: 'outbox' });
}

/** The Hub refused these updates for good (too large, undecodable): they stay as `failed` (still part of what the renderer shows) and are never resent. */
export function failDocUpdates(ctx: ReplicaContext, itemId: string, opIds: readonly string[], reason: string): void {
  const { db } = ctx;
  const stmt = db.prepare("UPDATE doc_pending SET state = 'failed', reason = ? WHERE op_id = ? AND item_id = ?");
  for (const id of opIds) stmt.run(reason.slice(0, 120), id, itemId);
  db.prepare('UPDATE docs SET last_error = ? WHERE item_id = ?').run(reason.slice(0, 120), itemId);
  ctx.emit({ kind: 'outbox' });
}

export function setDocError(ctx: ReplicaContext, itemId: string, message: string | null): void {
  ctx.db.prepare('UPDATE docs SET last_error = ? WHERE item_id = ?').run(message === null ? null : message.slice(0, 200), itemId);
}

// ---- What the driver should pull ----------------------------------------------------------------------------------------------------------------

export interface DocPullPlan {
  /** Documents the Hub has numbered updates for that this device lacks: pull after `afterSeq`. */
  pull: Array<{ itemId: string; afterSeq: number }>;
  /** Notes with no document row at all: fetch the Hub's state once. */
  snapshot: string[];
}

export function planDocPulls(ctx: ReplicaContext, limit = 200): DocPullPlan {
  const { db } = ctx;
  const pull = allRows<{ item_id: string; last_seq: number }>(
    db.prepare("SELECT d.item_id, d.last_seq FROM docs d JOIN items i ON i.item_id = d.item_id WHERE d.remote_seq > d.last_seq AND i.sync_state != 'pending' ORDER BY d.updated_at, d.item_id LIMIT ?"),
    limit,
  ).map((r) => ({ itemId: r.item_id, afterSeq: r.last_seq }));
  const snapshot = allRows<{ item_id: string }>(
    db.prepare("SELECT i.item_id FROM items i LEFT JOIN docs d ON d.item_id = i.item_id WHERE i.type IN ('note', 'bookmark') AND i.sync_state = 'synced' AND d.item_id IS NULL ORDER BY i.created_at, i.item_id LIMIT ?"),
    limit,
  ).map((r) => r.item_id);
  return { pull, snapshot };
}
