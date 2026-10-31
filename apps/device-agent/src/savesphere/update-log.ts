import { DOC_PUSH_BATCH_BYTES, DOC_STATE_CEILING_BYTES, DOC_UPDATE_CEILING_BYTES } from './ceilings.js';

/**
 * The opaque per-document update log of the desktop replica (PD-169). Every payload is bytes the Agent never decodes (it
 * has no Yjs): the Hub numbers updates per document (PD-158), the renderer applies `materialize()` in order.
 * Functions return a new state and never mutate their input, so the log maps one to one onto `doc_updates` rows.
 */
export interface LogEntry {
  seq: number;
  bytes: Uint8Array;
}

export interface PendingUpdate {
  opId: string;
  bytes: Uint8Array;
}

export interface UpdateLog {
  docId: string;
  /** Hub sequence covered by `snapshot`; `entries` all have `seq > baseSeq`. */
  baseSeq: number;
  /** A Hub-supplied full state at `baseSeq`, or null while the log still starts from the empty document. */
  snapshot: Uint8Array | null;
  entries: readonly LogEntry[];
  /** Local updates the Hub has not yet numbered, in the order they were made. */
  pending: readonly PendingUpdate[];
}

export type LogRejection = 'update-too-large' | 'doc-too-large' | 'gap' | 'unknown-op' | 'stale-snapshot';

export type LogResult =
  | { ok: true; log: UpdateLog; duplicate?: boolean }
  | { ok: false; reason: LogRejection; log: UpdateLog };

export function emptyLog(docId: string): UpdateLog {
  return { docId, baseSeq: 0, snapshot: null, entries: [], pending: [] };
}

export function lastSeq(log: UpdateLog): number {
  return log.entries.length > 0 ? log.entries[log.entries.length - 1].seq : log.baseSeq;
}

/** Stores one Hub-numbered update. A repeat of a stored seq is ignored; a seq that skips ahead is a gap and must be pulled first. */
export function append(log: UpdateLog, seq: number, bytes: Uint8Array): LogResult {
  if (bytes.byteLength > DOC_UPDATE_CEILING_BYTES) return { ok: false, reason: 'update-too-large', log };
  const last = lastSeq(log);
  if (seq <= last) return { ok: true, log, duplicate: true };
  if (seq !== last + 1) return { ok: false, reason: 'gap', log };
  return { ok: true, log: { ...log, entries: [...log.entries, { seq, bytes }] } };
}

export interface PullResult {
  /** Present when `afterSeq` is older than the log's base: the caller must start from this state. */
  snapshot: { bytes: Uint8Array; seq: number } | null;
  entries: readonly LogEntry[];
}

export function pull(log: UpdateLog, afterSeq: number): PullResult {
  const needsSnapshot = afterSeq < log.baseSeq && log.snapshot !== null;
  return {
    snapshot: needsSnapshot ? { bytes: log.snapshot as Uint8Array, seq: log.baseSeq } : null,
    entries: log.entries.filter((e) => e.seq > Math.max(afterSeq, log.baseSeq)),
  };
}

/**
 * Rebase: replace everything up to `uptoSeq` with a Hub-supplied snapshot. An `uptoSeq` beyond the stored log (the replica
 * was far behind) leaves an empty log based at that sequence; one older than the current base is refused.
 */
export function compact(log: UpdateLog, snapshotBytes: Uint8Array, uptoSeq: number): LogResult {
  if (snapshotBytes.byteLength > DOC_STATE_CEILING_BYTES) return { ok: false, reason: 'doc-too-large', log };
  if (uptoSeq < log.baseSeq) return { ok: false, reason: 'stale-snapshot', log };
  return { ok: true, log: { ...log, baseSeq: uptoSeq, snapshot: snapshotBytes, entries: log.entries.filter((e) => e.seq > uptoSeq) } };
}

/** Queues a local update for the next push. */
export function queuePending(log: UpdateLog, opId: string, bytes: Uint8Array): LogResult {
  if (bytes.byteLength > DOC_UPDATE_CEILING_BYTES) return { ok: false, reason: 'update-too-large', log };
  if (log.pending.some((p) => p.opId === opId)) return { ok: true, log, duplicate: true };
  return { ok: true, log: { ...log, pending: [...log.pending, { opId, bytes }] } };
}

/** The oldest pending updates whose total stays within one push batch (always at least one). */
export function pendingBatch(log: UpdateLog, maxBytes = DOC_PUSH_BATCH_BYTES): readonly PendingUpdate[] {
  const batch: PendingUpdate[] = [];
  let total = 0;
  for (const p of log.pending) {
    if (batch.length > 0 && total + p.bytes.byteLength > maxBytes) break;
    batch.push(p);
    total += p.bytes.byteLength;
  }
  return batch;
}

/**
 * The Hub accepted these ops. They leave the outbox; the numbered copy re-enters the log through `pull`/`append`, because
 * applying an update twice is harmless and the Hub's order is the only order.
 */
export function ackPending(log: UpdateLog, opIds: readonly string[]): LogResult {
  const acked = new Set(opIds);
  if (![...acked].every((id) => log.pending.some((p) => p.opId === id))) return { ok: false, reason: 'unknown-op', log };
  return { ok: true, log: { ...log, pending: log.pending.filter((p) => !acked.has(p.opId)) } };
}

/** Everything the renderer applies to reach the replica's current content: snapshot, numbered log, then pending local edits. */
export function materialize(log: UpdateLog): Uint8Array[] {
  return [...(log.snapshot ? [log.snapshot] : []), ...log.entries.map((e) => e.bytes), ...log.pending.map((p) => p.bytes)];
}
