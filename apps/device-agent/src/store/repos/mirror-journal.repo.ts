import { MIRROR_FRONT_MATTER_STORE_MAX, MIRROR_JOURNAL_REASONS, MIRROR_JOURNAL_STATES } from '@dude/contracts';
import type { MirrorCursorRecord, MirrorJournalReason, MirrorJournalRecord, MirrorJournalState } from '@dude/contracts';
import { allRows, getRow, transaction } from '@dude/sqlite-store';
import type { Db } from '@dude/sqlite-store';

/**
 * The Markdown mirror journal and its initial-sync cursor (32-SS3, Milestone 919 part B, PD-195; tables from device-store migration 0009). Pure persistence: no files, no network, no
 * clock (the caller supplies `now`). A row records where an item was last written, the SHA-256 of the exact text written there and the raw front matter beside it, never the text itself.
 * `local-only`: never synced, never in diagnostics, cleared by Clear data and Reset this device. A malformed entry is skipped (counted out), never thrown, like the watch journal.
 */

export const MIRROR_PAGE_MAX = 500;
const STATES: readonly string[] = MIRROR_JOURNAL_STATES;
const REASONS: readonly string[] = MIRROR_JOURNAL_REASONS;
const SHA_RE = /^[0-9a-f]{64}$/;

interface Row {
  device_id: string; grant_id: string; item_id: string; path: string; text_hash: string; front_matter: string | null; written_at: number; state: MirrorJournalState;
  reason: string | null; conflict_path: string | null; conflict_hash: string | null;
}

const toRecord = (r: Row): MirrorJournalRecord => ({
  itemId: r.item_id, path: r.path, textHash: r.text_hash, frontMatterRaw: r.front_matter, writtenAt: r.written_at, state: r.state, reason: r.reason as MirrorJournalReason | null,
  conflictPath: r.conflict_path, conflictHash: r.conflict_hash,
});

function isValid(deviceId: string, grantId: string, e: MirrorJournalRecord): boolean {
  if (deviceId.length < 1 || deviceId.length > 64 || grantId.length < 1 || grantId.length > 128) return false;
  if (typeof e.itemId !== 'string' || e.itemId.length < 1 || e.itemId.length > 64) return false;
  if (typeof e.path !== 'string' || e.path.length < 1 || e.path.length > 4096) return false;
  if (typeof e.textHash !== 'string' || !SHA_RE.test(e.textHash)) return false;
  if (e.frontMatterRaw !== null && (typeof e.frontMatterRaw !== 'string' || e.frontMatterRaw.length > MIRROR_FRONT_MATTER_STORE_MAX)) return false;
  if (!Number.isSafeInteger(e.writtenAt) || e.writtenAt < 0) return false;
  if (!STATES.includes(e.state)) return false;
  if (e.reason !== null && !REASONS.includes(e.reason)) return false;
  if (e.conflictPath !== null && (typeof e.conflictPath !== 'string' || e.conflictPath.length < 1 || e.conflictPath.length > 4096)) return false;
  if (e.conflictHash !== null && (typeof e.conflictHash !== 'string' || !SHA_RE.test(e.conflictHash))) return false;
  return true;
}

/** Upserts one item's row; one row per (device, grant, item), so a later write replaces it. Returns false for a malformed entry. */
export function recordMirrorEntry(db: Db, deviceId: string, grantId: string, entry: MirrorJournalRecord): boolean {
  if (!isValid(deviceId, grantId, entry)) return false;
  db.prepare(
    `INSERT INTO mirror_journal(device_id, grant_id, item_id, path, text_hash, front_matter, written_at, state, reason, conflict_path, conflict_hash) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(device_id, grant_id, item_id) DO UPDATE SET path = excluded.path, text_hash = excluded.text_hash, front_matter = excluded.front_matter, written_at = excluded.written_at,
       state = excluded.state, reason = excluded.reason, conflict_path = excluded.conflict_path, conflict_hash = excluded.conflict_hash`,
  ).run(deviceId, grantId, entry.itemId, entry.path, entry.textHash, entry.frontMatterRaw, entry.writtenAt, entry.state, entry.reason, entry.conflictPath, entry.conflictHash);
  return true;
}

/** Records a batch in ONE transaction; returns how many were valid. A malformed entry is skipped, not fatal. */
export function recordMirrorEntries(db: Db, deviceId: string, grantId: string, entries: readonly MirrorJournalRecord[]): number {
  return transaction(db, () => {
    let n = 0;
    for (const entry of entries) if (recordMirrorEntry(db, deviceId, grantId, entry)) n += 1;
    return n;
  });
}

/** The rows that exist for these item ids of a grant (at most 500 per call; an item with no row is simply absent). */
export function lookupMirrorEntries(db: Db, deviceId: string, grantId: string, itemIds: readonly string[]): MirrorJournalRecord[] {
  const out: MirrorJournalRecord[] = [];
  const select = db.prepare('SELECT * FROM mirror_journal WHERE device_id = ? AND grant_id = ? AND item_id = ?');
  for (const itemId of itemIds.slice(0, MIRROR_PAGE_MAX)) {
    const row = getRow<Row>(select, deviceId, grantId, itemId);
    if (row !== undefined) out.push(toRecord(row));
  }
  return out;
}

/** The row whose path equals this one, ignoring case; an exact-case match wins when several differ only by case. */
export function lookupMirrorPath(db: Db, deviceId: string, grantId: string, path: string): MirrorJournalRecord | null {
  const row = getRow<Row>(
    db.prepare('SELECT * FROM mirror_journal INDEXED BY mirror_journal_path WHERE device_id = ? AND grant_id = ? AND path = ? COLLATE NOCASE ORDER BY (path = ?) DESC, item_id LIMIT 1'), deviceId, grantId, path, path,
  );
  return row === undefined ? null : toRecord(row);
}

/** One page of a grant's journal in item-id order, after `after` (exclusive). `next` is the last id when a further page may exist. */
export function pageMirrorEntries(db: Db, deviceId: string, grantId: string, after: string | null, limit: number): { entries: MirrorJournalRecord[]; next: string | null } {
  const size = Math.min(Math.max(1, Math.floor(limit)), MIRROR_PAGE_MAX);
  const rows = after === null
    ? allRows<Row>(db.prepare('SELECT * FROM mirror_journal WHERE device_id = ? AND grant_id = ? ORDER BY item_id LIMIT ?'), deviceId, grantId, size)
    : allRows<Row>(db.prepare('SELECT * FROM mirror_journal WHERE device_id = ? AND grant_id = ? AND item_id > ? ORDER BY item_id LIMIT ?'), deviceId, grantId, after, size);
  const entries = rows.map(toRecord);
  return { entries, next: entries.length === size ? entries[entries.length - 1].itemId : null };
}

/** Rows per state and the newest write time of a grant (counts only: no path, no hash). */
export function mirrorCounts(db: Db, deviceId: string, grantId: string): { byState: Record<MirrorJournalState, number>; lastWrittenAt: number | null } {
  const byState = Object.fromEntries(MIRROR_JOURNAL_STATES.map((s) => [s, 0])) as Record<MirrorJournalState, number>;
  for (const r of allRows<{ state: MirrorJournalState; n: number }>(db.prepare('SELECT state, COUNT(*) AS n FROM mirror_journal WHERE device_id = ? AND grant_id = ? GROUP BY state'), deviceId, grantId)) byState[r.state] = r.n;
  const last = getRow<{ t: number | null }>(db.prepare('SELECT MAX(written_at) AS t FROM mirror_journal WHERE device_id = ? AND grant_id = ?'), deviceId, grantId)?.t ?? null;
  return { byState, lastWrittenAt: last };
}

/** Forgets one item's row, or the whole grant (its rows and its cursor: the grant was revoked). Never touches a file. Returns the journal rows removed. */
export function forgetMirror(db: Db, deviceId: string, grantId: string, itemId?: string): number {
  if (itemId !== undefined) return Number(db.prepare('DELETE FROM mirror_journal WHERE device_id = ? AND grant_id = ? AND item_id = ?').run(deviceId, grantId, itemId).changes);
  return transaction(db, () => {
    const removed = Number(db.prepare('DELETE FROM mirror_journal WHERE device_id = ? AND grant_id = ?').run(deviceId, grantId).changes);
    db.prepare('DELETE FROM mirror_cursor WHERE device_id = ? AND grant_id = ?').run(deviceId, grantId);
    return removed;
  });
}

export function getMirrorCursor(db: Db, deviceId: string, grantId: string): MirrorCursorRecord {
  const row = getRow<{ cursor: string | null; done: number }>(db.prepare('SELECT cursor, done FROM mirror_cursor WHERE device_id = ? AND grant_id = ?'), deviceId, grantId);
  return row === undefined ? { cursor: null, done: false } : { cursor: row.cursor, done: row.done === 1 };
}

export function setMirrorCursor(db: Db, deviceId: string, grantId: string, cursor: string | null, done: boolean, now: number): void {
  db.prepare(
    `INSERT INTO mirror_cursor(device_id, grant_id, cursor, done, updated_at) VALUES(?, ?, ?, ?, ?)
     ON CONFLICT(device_id, grant_id) DO UPDATE SET cursor = excluded.cursor, done = excluded.done, updated_at = excluded.updated_at`,
  ).run(deviceId, grantId, cursor, done ? 1 : 0, Math.max(0, Math.trunc(now)));
}
