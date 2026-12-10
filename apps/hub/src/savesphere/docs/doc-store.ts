import { randomBytes } from 'node:crypto';
import * as Y from 'yjs';
import { transaction } from '@dude-devtools/sqlite-store';
import type { Db } from '@dude-devtools/sqlite-store';
import { createUuidv7Generator, shouldSnapshot } from '@dude-devtools/savesphere';
import { DOC_STATE_CEILING_BYTES, DOC_UPDATE_CEILING_BYTES, RESTORE_ORIGIN, RESTORE_TRANSACTION_BYTES, createNoteDoc, repairDuplicateBlockIds, restoreAsBatchedForwardEdit } from '@dude-devtools/savesphere-doc';
import { createMaterializer } from './materializer.js';
import type { DocHost, Materializer, Scheduler } from './materializer.js';

/** The HTTP batch ceiling of PD-158 (a push of several updates for one document), twice the single-update ceiling of PD-161. */
export const DOC_BATCH_CEILING_BYTES = 512 * 1024;
/** Updates one `pullUpdates` page returns at most, and the soft byte cap that ends a page early (at least one update is always returned). */
export const DOC_PULL_LIMIT_DEFAULT = 100;
export const DOC_PULL_LIMIT_MAX = 500;
export const DOC_PULL_PAGE_BYTES = 1024 * 1024;
/** Documents kept decoded in memory. */
export const DOC_CACHE_SIZE = 32;

/** Transaction origin of an update the Hub applies on behalf of a writer (the Yjs side of `source`). */
const REMOTE_ORIGIN = 'savesphere:remote';

export type DocErrorCode = 'not-found' | 'unsupported-type' | 'update-too-large' | 'doc-too-large' | 'batch-too-large' | 'invalid-update';

/**
 * A refused document write. `update-too-large`, `doc-too-large` and `batch-too-large` are the PD-161 ceilings (the routes answer 413);
 * `invalid-update` is bytes Yjs could not decode (400). Nothing was stored when one is thrown. `bytes` and `limit` describe the ceiling.
 */
export class DocError extends Error {
  constructor(readonly code: DocErrorCode, message: string, readonly bytes?: number, readonly limit?: number) {
    super(message);
    this.name = 'DocError';
  }
}

export type UpdateOrigin = 'client' | 'hub-repair' | 'restore';

export interface AppliedUpdate {
  /** The per-document number of the update (the newest number when it changed nothing). */
  seq: number;
  /** The update changed nothing (a replay): it was not stored and consumed no number. */
  duplicate: boolean;
}

export interface DocAppliedEvent {
  itemId: string;
  seq: number;
  update: Uint8Array;
  origin: UpdateOrigin;
  deviceId: string | null;
  /** The `source` the caller passed to `applyUpdate` (the socket subscription that wrote it), so a broadcast can skip the writer. */
  source: unknown;
}

export interface DocStateView {
  /** `Y.encodeStateAsUpdate` of the merged document: a replica that rebases replaces its log with this at `seq`. */
  state: Uint8Array;
  seq: number;
  bytes: number;
}

export interface PulledUpdate {
  seq: number;
  update: Uint8Array;
  origin: UpdateOrigin;
  deviceId: string | null;
  at: string;
}

export interface PulledUpdates {
  updates: PulledUpdate[];
  /** The newest update number of the document (not of the page). */
  lastSeq: number;
  hasMore: boolean;
}

export const SNAPSHOT_KINDS_STORED = ['idle', 'pre-restore', 'named', 'restore-base'] as const;
export type StoredSnapshotKind = (typeof SNAPSHOT_KINDS_STORED)[number];

export interface DocRestoreResult {
  /** The live document changed (a restore to the current content changes nothing and writes no `pre-restore` snapshot). */
  changed: boolean;
  /** The `pre-restore` snapshot written first (PD-166), or null when nothing changed. */
  preRestoreId: string | null;
  /** The forward updates the restore stored (each at most 64 KiB, PD-161). */
  updates: number;
  /** The document's newest update number afterwards. */
  seq: number;
}

export interface DocAuditEvent {
  event: 'savesphere.doc-refused' | 'savesphere.doc-repaired';
  outcome: 'success' | 'denied';
  deviceId: string | null;
  /** Identifiers and counts only. */
  detail: Record<string, string | number>;
  at: number;
}

export interface DocLimits {
  stateBytes: number;
  updateBytes: number;
  batchBytes: number;
}

export interface DocStoreOptions {
  /** The open `savesphere.db`. */
  db: Db;
  now?: () => number;
  host: DocHost;
  /** Debounce clock of the materializer; specs inject a manual one so nothing waits on a real timer. */
  scheduler?: Scheduler;
  materialize?: { quietMs?: number; maxWaitMs?: number; retryMs?: number };
  /** The PD-161 ceilings; specs lower them to test the exact boundary without building 4 MiB. */
  limits?: Partial<DocLimits>;
  cacheSize?: number;
  newId?: () => string;
  audit?: (event: DocAuditEvent) => void;
  onMaterializeError?: (itemId: string, error: unknown) => void;
}

export interface DocStore {
  /**
   * Creates the empty document of an item that has none (`createNoteDoc`) and returns its sequence number (0 for a new one). The items
   * service calls it when it creates a note, so a new note's body starts empty; every other method creates it on first use.
   */
  ensureDoc(itemId: string): number;
  /**
   * Gives a new item (a conflict copy, PD-159) the merged body of another: its state is the original's at its newest number, stored as the
   * copy's first update (origin `restore`, no device) so a replica that pulls from 0 receives the whole body. A source without edits yields an
   * empty body. A copy that already has a body is left alone. The materializer's catch-up derives its passages and links.
   */
  copyDoc(fromItemId: string, toItemId: string): void;
  /**
   * Gives a new note the EXACT Yjs state of an export package (Milestone 886, PD-179): it replaces the empty body `ensureDoc` made (a note that already has edits is refused with
   * `invalid-update`), checks that the bytes decode and fit the state ceiling (`doc-too-large`), stores them as the document's first update (origin
   * `restore`, no device: a replica that pulls from 0 receives the whole body, like `copyDoc`) and as an `idle` snapshot, and leaves materialization (passages, links, the
   * `doc` feed row) to `materializer.run`. It queues no event, so nothing touches the item's metadata. Runs inside the caller's transaction.
   */
  importDoc(itemId: string, state: Uint8Array, at: number): void;
  /**
   * Gives a NEW note or bookmark the body a capture built (Milestone 894, PD-161, PD-184): `updates` are the transactions of `markdownToDoc` in order (each at most the update
   * ceiling), stored as numbered updates 1 to n (origin `restore`, no device, so a replica that pulls from 0 receives the whole body), the document state after them as the state
   * (at most the state ceiling, `doc-too-large`) and nothing else: no snapshot, and NO event queued, so nothing touches the item's metadata and a rolled-back capture leaves nothing behind
   * in memory. A body that already has edits is refused (`invalid-update`). Runs inside the caller's transaction; the caller runs the materializer.
   */
  importUpdates(itemId: string, updates: readonly Uint8Array[], at: number): void;
  /** Delivers the events of updates applied inside a transaction that has now committed (a capture appends to a live document in its own transaction). A no-op inside a transaction. */
  flushEvents(): void;
  /**
   * Applies one writer's update: refuses it over the ceilings, merges it into the document, numbers it (`last_seq + 1`) and stores it in the
   * log in one transaction, then notifies `onApplied` and schedules materialization. Yjs makes a replay a no-op, which is answered as
   * `duplicate` without consuming a number. The first load of a document repairs duplicate block IDs and stores the repair as a Hub-authored update.
   * The writer's own derived data (passages, links) is never an input here; the Hub recomputes it (see `materializer.ts`).
   */
  applyUpdate(itemId: string, update: Uint8Array, deviceId: string | null, options?: { source?: unknown; origin?: UpdateOrigin }): AppliedUpdate;
  /** The PD-158 HTTP batch push: all updates or none, at most 512 KiB in total and 256 KiB each. */
  batchPush(itemId: string, updates: readonly Uint8Array[], deviceId: string | null): { results: AppliedUpdate[]; lastSeq: number };
  /** Updates after `afterSeq` in order (the log a replica extends). */
  pullUpdates(itemId: string, afterSeq: number, limit?: number): PulledUpdates;
  /** The merged state and its sequence number (what a replica rebases onto). */
  getState(itemId: string): DocStateView;
  /** The state vector of the merged document (sync step 1 of the live socket). */
  stateVector(itemId: string): Uint8Array;
  /** What a peer with `stateVector` is missing (sync step 2 of the live socket). */
  diffSince(itemId: string, stateVector: Uint8Array): Uint8Array;
  /** Stores a full-state snapshot of the document now and marks it covered; the history milestone's `named`, `pre-restore` and `restore-base` writers use it. */
  createSnapshot(itemId: string, kind: StoredSnapshotKind, options?: { label?: string }): string;
  /** The idle snapshot sweep (PD-166): returns how many documents were snapshotted. */
  snapshotIfIdle(now?: number): number;
  /**
   * Restores a stored snapshot of the item as a forward edit (PD-166), in one transaction: writes a `pre-restore` snapshot of the live state first, forks the
   * chosen snapshot, and stores the difference as numbered updates of origin `restore`, split into transactions of at most 64 KiB (PD-161). Nothing is
   * rewound: the log and the history only grow, and the `pre-restore` snapshot makes the restore itself undoable. Subscribers (the socket) see each update like
   * any other. `not-found` for a snapshot of another item.
   */
  restoreSnapshot(itemId: string, snapshotId: string): DocRestoreResult;
  /** Subscribes to every applied update (including the Hub's own repair). */
  onApplied(listener: (event: DocAppliedEvent) => void): () => void;
  materializer: Materializer;
  /** The PD-161 ceilings in force (the defaults, or what the specs lowered them to). */
  readonly limits: Readonly<DocLimits>;
  /** Drops the decoded copy of an item (it was purged or restored); the next call reloads it. */
  evict(itemId: string): void;
  dispose(): void;
}

interface CacheEntry {
  doc: Y.Doc;
  seq: number;
}

const iso = (ms: number): string => new Date(ms).toISOString();

export function createDocStore(options: DocStoreOptions): DocStore {
  const { db } = options;
  const now = options.now ?? Date.now;
  const limits: DocLimits = { stateBytes: DOC_STATE_CEILING_BYTES, updateBytes: DOC_UPDATE_CEILING_BYTES, batchBytes: DOC_BATCH_CEILING_BYTES, ...options.limits };
  const cacheSize = options.cacheSize ?? DOC_CACHE_SIZE;
  const newId = options.newId ?? createUuidv7Generator(now, (length) => randomBytes(length));
  const cache = new Map<string, CacheEntry>();
  const listeners = new Set<(event: DocAppliedEvent) => void>();
  const refusedAt = new Map<string, number>();

  const materializer: Materializer = createMaterializer({
    db, host: options.host, now,
    load: (itemId) => load(itemId, false),
    settle: (itemId, ok) => {
      if (ok) release();
      else {
        pendingEvents.length = 0;
        evict(itemId);
      }
    },
    ...(options.scheduler ? { scheduler: options.scheduler } : {}),
    ...(options.materialize?.quietMs === undefined ? {} : { quietMs: options.materialize.quietMs }),
    ...(options.materialize?.maxWaitMs === undefined ? {} : { maxWaitMs: options.materialize.maxWaitMs }),
    ...(options.materialize?.retryMs === undefined ? {} : { retryMs: options.materialize.retryMs }),
    ...(options.onMaterializeError ? { onError: options.onMaterializeError } : {}),
  });

  function evict(itemId: string): void {
    const entry = cache.get(itemId);
    if (entry === undefined) return;
    cache.delete(itemId);
    entry.doc.destroy();
  }

  function remember(itemId: string, entry: CacheEntry): void {
    cache.delete(itemId);
    cache.set(itemId, entry);
    while (cache.size > cacheSize) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      evict(oldest);
    }
  }

  function requireNote(itemId: string): void {
    const row = db.prepare('SELECT type FROM items WHERE id = ?').get(itemId) as { type: string } | undefined;
    if (row === undefined) throw new DocError('not-found', 'That item does not exist.');
    // A bookmark has a body of its own for the owner's notes (PD-182); a file and a vault item have none.
    if (row.type !== 'note' && row.type !== 'bookmark') throw new DocError('unsupported-type', 'Only a note or a bookmark has a document body.');
  }

  function audit(event: DocAuditEvent['event'], outcome: DocAuditEvent['outcome'], deviceId: string | null, detail: DocAuditEvent['detail'], throttleKey?: string): void {
    if (options.audit === undefined) return;
    const at = now();
    if (throttleKey !== undefined) {
      const last = refusedAt.get(throttleKey);
      if (last !== undefined && at - last < 60_000) return;
      refusedAt.set(throttleKey, at);
      if (refusedAt.size > 1024) refusedAt.clear();
    }
    try { options.audit({ event, outcome, deviceId, detail, at }); } catch { /* auditing never changes what the writer sees */ }
  }

  function emit(event: DocAppliedEvent): void {
    for (const listener of [...listeners]) {
      try { listener(event); } catch { /* a broken subscriber must not fail a committed write */ }
    }
  }

  const nextNumber = (itemId: string): number => (db.prepare('SELECT last_seq FROM doc_state WHERE item_id = ?').get(itemId) as { last_seq: number }).last_seq + 1;

  /** Writes one numbered update and the state it produced; returns the number. The caller is inside a transaction. */
  function persist(itemId: string, update: Uint8Array, state: Uint8Array, origin: UpdateOrigin, deviceId: string | null, at: number): number {
    const seq = nextNumber(itemId);
    const stamp = iso(at);
    db.prepare('INSERT INTO doc_updates(item_id, seq, update_bytes, bytes, origin, device_id, at) VALUES(?, ?, ?, ?, ?, ?, ?)')
      .run(itemId, seq, update, update.byteLength, origin, deviceId, stamp);
    db.prepare('UPDATE doc_state SET state = ?, state_bytes = ?, last_seq = ?, last_edit_at = ?, updated_at = ? WHERE item_id = ?')
      .run(state, state.byteLength, seq, stamp, stamp, itemId);
    return seq;
  }

  function ensureDoc(itemId: string): number {
    return transaction(db, () => {
      requireNote(itemId);
      const row = db.prepare('SELECT last_seq FROM doc_state WHERE item_id = ?').get(itemId) as { last_seq: number } | undefined;
      if (row !== undefined) return row.last_seq;
      const state = Y.encodeStateAsUpdate(createNoteDoc());
      const stamp = iso(now());
      db.prepare('INSERT INTO doc_state(item_id, state, state_bytes, last_seq, last_edit_at, snapshotted_seq, materialized_seq, updated_at) VALUES(?, ?, ?, 0, NULL, 0, 0, ?)')
        .run(itemId, state, state.byteLength, stamp);
      return 0;
    });
  }

  /** Loads the decoded document of an item (a cached one when it still matches the stored sequence number). Inside a transaction. */
  function load(itemId: string, open: boolean): CacheEntry {
    ensureDoc(itemId);
    const seq = (db.prepare('SELECT last_seq FROM doc_state WHERE item_id = ?').get(itemId) as { last_seq: number }).last_seq;
    let entry = cache.get(itemId);
    let fresh = false;
    if (entry === undefined || entry.seq !== seq) {
      evict(itemId);
      const row = db.prepare('SELECT state FROM doc_state WHERE item_id = ?').get(itemId) as { state: Uint8Array };
      const doc = createNoteDoc();
      Y.applyUpdate(doc, row.state, REMOTE_ORIGIN);
      entry = { doc, seq };
      fresh = true;
    }
    remember(itemId, entry);
    if (fresh || open) repair(itemId, entry);
    return entry;
  }

  /** Repairs duplicate (and missing) block IDs in a local-origin transaction and stores the repair as a Hub-authored update (PD-162). */
  function repair(itemId: string, entry: CacheEntry): void {
    let emitted: Uint8Array | null = null;
    const capture = (update: Uint8Array): void => { emitted = update; };
    entry.doc.on('update', capture);
    let repaired = 0;
    try {
      repaired = repairDuplicateBlockIds(entry.doc).repaired;
    } finally {
      entry.doc.off('update', capture);
    }
    if (repaired === 0 || emitted === null) return;
    const update: Uint8Array = emitted;
    const at = now();
    entry.seq = persist(itemId, update, Y.encodeStateAsUpdate(entry.doc), 'hub-repair', null, at);
    audit('savesphere.doc-repaired', 'success', null, { itemId, repaired, seq: entry.seq });
    pendingEvents.push({ itemId, seq: entry.seq, update, origin: 'hub-repair', deviceId: null, source: null });
  }

  /** Events of the transaction in flight; released after the outermost commit so a subscriber never sees an update that rolled back. */
  const pendingEvents: DocAppliedEvent[] = [];

  function release(): void {
    if (db.isTransaction) return;
    for (const event of pendingEvents.splice(0)) {
      emit(event);
      materializer.schedule(event.itemId);
    }
  }

  function guarded<T>(itemId: string, run: () => T): T {
    const queued = pendingEvents.length;
    try {
      const result = transaction(db, run);
      release();
      return result;
    } catch (error) {
      pendingEvents.length = queued;
      evict(itemId);
      throw error;
    }
  }

  function applyOne(itemId: string, update: Uint8Array, deviceId: string | null, source: unknown, origin: UpdateOrigin = 'client'): AppliedUpdate {
    const deviceOf = deviceId;
    if (update.byteLength > limits.updateBytes) {
      audit('savesphere.doc-refused', 'denied', deviceOf, { itemId, reason: 'update-too-large', bytes: update.byteLength, limit: limits.updateBytes }, `${itemId}:update`);
      throw new DocError('update-too-large', 'The change is larger than one update may be.', update.byteLength, limits.updateBytes);
    }
    const entry = load(itemId, false);
    let changed = false;
    const mark = (): void => { changed = true; };
    entry.doc.on('update', mark);
    try {
      Y.applyUpdate(entry.doc, update, REMOTE_ORIGIN);
    } catch {
      throw new DocError('invalid-update', 'The update could not be read.');
    } finally {
      entry.doc.off('update', mark);
    }
    const pendingStructs = entry.doc.store.pendingStructs !== null || entry.doc.store.pendingDs !== null;
    if (!changed && !pendingStructs) return { seq: entry.seq, duplicate: true };
    const state = Y.encodeStateAsUpdate(entry.doc);
    if (state.byteLength > limits.stateBytes) {
      audit('savesphere.doc-refused', 'denied', deviceOf, { itemId, reason: 'doc-too-large', bytes: state.byteLength, limit: limits.stateBytes }, `${itemId}:state`);
      throw new DocError('doc-too-large', 'The change would make the note larger than a note may be.', state.byteLength, limits.stateBytes);
    }
    entry.seq = persist(itemId, update, state, origin, deviceId, now());
    pendingEvents.push({ itemId, seq: entry.seq, update, origin, deviceId, source });
    return { seq: entry.seq, duplicate: false };
  }

  /** Stores a full-state snapshot of the loaded document and marks it covered. The caller is inside a transaction and has loaded the document. */
  function insertSnapshot(itemId: string, kind: StoredSnapshotKind, label: string | null): string {
    const row = db.prepare('SELECT state, state_bytes, last_seq FROM doc_state WHERE item_id = ?').get(itemId) as { state: Uint8Array; state_bytes: number; last_seq: number };
    const id = newId();
    db.prepare('INSERT INTO doc_snapshots(id, item_id, seq, state, bytes, kind, label, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, itemId, row.last_seq, row.state, row.state_bytes, kind, label, iso(now()));
    db.prepare('UPDATE doc_state SET snapshotted_seq = ? WHERE item_id = ?').run(row.last_seq, itemId);
    return id;
  }

  function restoreSnapshot(itemId: string, snapshotId: string): DocRestoreResult {
    requireNote(itemId);
    const snapshot = db.prepare('SELECT state FROM doc_snapshots WHERE id = ? AND item_id = ?').get(snapshotId, itemId) as { state: Uint8Array } | undefined;
    if (snapshot === undefined) throw new DocError('not-found', 'That version does not exist.');
    const entry = load(itemId, false);
    // The difference is computed on a scratch copy, then stored through the same path as any update, so the ceilings and the cached document hold.
    const scratch = createNoteDoc();
    let planned: ReturnType<typeof restoreAsBatchedForwardEdit>;
    try {
      Y.applyUpdate(scratch, Y.encodeStateAsUpdate(entry.doc), REMOTE_ORIGIN);
      planned = restoreAsBatchedForwardEdit(scratch, snapshot.state, RESTORE_TRANSACTION_BYTES, RESTORE_ORIGIN);
    } finally {
      scratch.destroy();
    }
    if (!planned.changed) return { changed: false, preRestoreId: null, updates: 0, seq: entry.seq };
    const preRestoreId = insertSnapshot(itemId, 'pre-restore', null);
    for (const update of planned.updates) applyOne(itemId, update, null, null, 'restore');
    return { changed: true, preRestoreId, updates: planned.updates.length, seq: load(itemId, false).seq };
  }

  function copyDoc(fromItemId: string, toItemId: string): void {
    transaction(db, () => {
      requireNote(toItemId);
      if (db.prepare('SELECT 1 AS x FROM doc_state WHERE item_id = ?').get(toItemId) !== undefined) return;
      const source = db.prepare('SELECT state, state_bytes, last_seq FROM doc_state WHERE item_id = ?').get(fromItemId) as { state: Uint8Array; state_bytes: number; last_seq: number } | undefined;
      if (source === undefined || source.last_seq === 0) {
        ensureDoc(toItemId);
        return;
      }
      const stamp = iso(now());
      db.prepare('INSERT INTO doc_state(item_id, state, state_bytes, last_seq, last_edit_at, snapshotted_seq, materialized_seq, updated_at) VALUES(?, ?, ?, 1, ?, 0, 0, ?)')
        .run(toItemId, source.state, source.state_bytes, stamp, stamp);
      db.prepare("INSERT INTO doc_updates(item_id, seq, update_bytes, bytes, origin, device_id, at) VALUES(?, 1, ?, ?, 'restore', NULL, ?)")
        .run(toItemId, source.state, source.state_bytes, stamp);
    });
  }

  function importDoc(itemId: string, state: Uint8Array, at: number): void {
    if (state.byteLength > limits.stateBytes) throw new DocError('doc-too-large', 'The note is larger than a note may be.', state.byteLength, limits.stateBytes);
    const scratch = createNoteDoc();
    try {
      Y.applyUpdate(scratch, state, REMOTE_ORIGIN);
    } catch {
      throw new DocError('invalid-update', 'The note state could not be read.');
    } finally {
      scratch.destroy();
    }
    transaction(db, () => {
      requireNote(itemId);
      ensureDoc(itemId);
      const row = db.prepare('SELECT last_seq FROM doc_state WHERE item_id = ?').get(itemId) as { last_seq: number };
      if (row.last_seq !== 0) throw new DocError('invalid-update', 'The note already has edits.');
      const stamp = iso(at);
      db.prepare('UPDATE doc_state SET state = ?, state_bytes = ?, last_seq = 1, last_edit_at = ?, snapshotted_seq = 0, materialized_seq = 0, updated_at = ? WHERE item_id = ?')
        .run(state, state.byteLength, stamp, stamp, itemId);
      db.prepare("INSERT INTO doc_updates(item_id, seq, update_bytes, bytes, origin, device_id, at) VALUES(?, 1, ?, ?, 'restore', NULL, ?)")
        .run(itemId, state, state.byteLength, stamp);
      evict(itemId);
      insertSnapshot(itemId, 'idle', null);
    });
  }

  function importUpdates(itemId: string, updates: readonly Uint8Array[], at: number): void {
    for (const update of updates) {
      if (update.byteLength > limits.updateBytes) throw new DocError('update-too-large', 'The change is larger than one update may be.', update.byteLength, limits.updateBytes);
    }
    const scratch = createNoteDoc();
    let state: Uint8Array;
    try {
      for (const update of updates) Y.applyUpdate(scratch, update, REMOTE_ORIGIN);
      state = Y.encodeStateAsUpdate(scratch);
    } catch {
      throw new DocError('invalid-update', 'The note body could not be read.');
    } finally {
      scratch.destroy();
    }
    if (state.byteLength > limits.stateBytes) throw new DocError('doc-too-large', 'The note is larger than a note may be.', state.byteLength, limits.stateBytes);
    transaction(db, () => {
      requireNote(itemId);
      ensureDoc(itemId);
      const row = db.prepare('SELECT last_seq FROM doc_state WHERE item_id = ?').get(itemId) as { last_seq: number };
      if (row.last_seq !== 0) throw new DocError('invalid-update', 'The note already has edits.');
      if (updates.length === 0) return;
      const stamp = iso(at);
      const insert = db.prepare("INSERT INTO doc_updates(item_id, seq, update_bytes, bytes, origin, device_id, at) VALUES(?, ?, ?, ?, 'restore', NULL, ?)");
      updates.forEach((update, index) => insert.run(itemId, index + 1, update, update.byteLength, stamp));
      db.prepare('UPDATE doc_state SET state = ?, state_bytes = ?, last_seq = ?, last_edit_at = ?, snapshotted_seq = 0, materialized_seq = 0, updated_at = ? WHERE item_id = ?')
        .run(state, state.byteLength, updates.length, stamp, stamp, itemId);
      evict(itemId);
    });
  }

  return {
    ensureDoc: (itemId) => transaction(db, () => ensureDoc(itemId)),
    copyDoc,
    importDoc,
    importUpdates,
    flushEvents: release,
    applyUpdate: (itemId, update, deviceId, opts) => guarded(itemId, () => { requireNote(itemId); return applyOne(itemId, update, deviceId, opts?.source ?? null, opts?.origin); }),
    batchPush(itemId, updates, deviceId) {
      const total = updates.reduce((sum, u) => sum + u.byteLength, 0);
      if (total > limits.batchBytes) {
        audit('savesphere.doc-refused', 'denied', deviceId, { itemId, reason: 'batch-too-large', bytes: total, limit: limits.batchBytes }, `${itemId}:batch`);
        throw new DocError('batch-too-large', 'The batch is larger than one push may be.', total, limits.batchBytes);
      }
      return guarded(itemId, () => {
        requireNote(itemId);
        const results = updates.map((update) => applyOne(itemId, update, deviceId, null));
        return { results, lastSeq: load(itemId, false).seq };
      });
    },
    pullUpdates(itemId, afterSeq, limit = DOC_PULL_LIMIT_DEFAULT) {
      return guarded(itemId, () => {
        requireNote(itemId);
        const entry = load(itemId, true);
        const after = Number.isSafeInteger(afterSeq) && afterSeq > 0 ? afterSeq : 0;
        const size = Math.min(Math.max(Math.trunc(limit) || DOC_PULL_LIMIT_DEFAULT, 1), DOC_PULL_LIMIT_MAX);
        const rows = db.prepare('SELECT seq, update_bytes, origin, device_id, at FROM doc_updates WHERE item_id = ? AND seq > ? ORDER BY seq LIMIT ?')
          .all(itemId, after, size + 1) as Array<{ seq: number; update_bytes: Uint8Array; origin: UpdateOrigin; device_id: string | null; at: string }>;
        const updates: PulledUpdate[] = [];
        let bytes = 0;
        let hasMore = rows.length > size;
        for (const row of rows.slice(0, size)) {
          if (updates.length > 0 && bytes + row.update_bytes.byteLength > DOC_PULL_PAGE_BYTES) { hasMore = true; break; }
          bytes += row.update_bytes.byteLength;
          updates.push({ seq: row.seq, update: row.update_bytes, origin: row.origin, deviceId: row.device_id, at: row.at });
        }
        return { updates, lastSeq: entry.seq, hasMore };
      });
    },
    getState(itemId) {
      return guarded(itemId, () => {
        requireNote(itemId);
        load(itemId, true);
        const row = db.prepare('SELECT state, state_bytes, last_seq FROM doc_state WHERE item_id = ?').get(itemId) as { state: Uint8Array; state_bytes: number; last_seq: number };
        return { state: row.state, seq: row.last_seq, bytes: row.state_bytes };
      });
    },
    stateVector: (itemId) => guarded(itemId, () => { requireNote(itemId); return Y.encodeStateVector(load(itemId, true).doc); }),
    diffSince: (itemId, stateVector) => guarded(itemId, () => {
      requireNote(itemId);
      try {
        return Y.encodeStateAsUpdate(load(itemId, false).doc, stateVector);
      } catch {
        throw new DocError('invalid-update', 'The state vector could not be read.');
      }
    }),
    createSnapshot(itemId, kind, opts) {
      return guarded(itemId, () => {
        requireNote(itemId);
        load(itemId, false);
        return insertSnapshot(itemId, kind, opts?.label ?? null);
      });
    },
    restoreSnapshot: (itemId, snapshotId) => guarded(itemId, () => restoreSnapshot(itemId, snapshotId)),
    snapshotIfIdle(at = now()) {
      const dirty = db.prepare('SELECT item_id, last_edit_at FROM doc_state WHERE snapshotted_seq < last_seq AND last_edit_at IS NOT NULL ORDER BY last_edit_at').all() as Array<{ item_id: string; last_edit_at: string }>;
      let taken = 0;
      for (const row of dirty) {
        const last = db.prepare("SELECT MAX(created_at) AS at FROM doc_snapshots WHERE item_id = ? AND kind = 'idle'").get(row.item_id) as { at: string | null };
        const due = shouldSnapshot({ dirty: true, lastEditAt: Date.parse(row.last_edit_at), lastSnapshotAt: last.at === null ? null : Date.parse(last.at), now: at });
        if (!due) continue;
        transaction(db, () => {
          const state = db.prepare('SELECT state, state_bytes, last_seq FROM doc_state WHERE item_id = ?').get(row.item_id) as { state: Uint8Array; state_bytes: number; last_seq: number };
          db.prepare("INSERT INTO doc_snapshots(id, item_id, seq, state, bytes, kind, label, created_at) VALUES(?, ?, ?, ?, ?, 'idle', NULL, ?)")
            .run(newId(), row.item_id, state.last_seq, state.state, state.state_bytes, iso(at));
          db.prepare('UPDATE doc_state SET snapshotted_seq = ? WHERE item_id = ?').run(state.last_seq, row.item_id);
        });
        taken += 1;
      }
      return taken;
    },
    onApplied(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    materializer,
    limits,
    evict,
    dispose() {
      materializer.dispose();
      listeners.clear();
      for (const id of [...cache.keys()]) evict(id);
    },
  };
}
