import { MIRROR_ATTENTION_LIMIT_MAX, MIRROR_BASE_BODY_MAX_CHARS, MIRROR_FRONT_MATTER_STORE_MAX, MIRROR_JOURNAL_BATCH_MAX, MIRROR_JOURNAL_REASONS, MIRROR_JOURNAL_STATES } from '@dude-devtools/contracts';
import type { MirrorAttentionEntry, MirrorCursorRecord, MirrorJournalReason, MirrorJournalRecord, MirrorJournalState } from '@dude-devtools/contracts';
import { allRows, getRow, transaction } from '@dude-devtools/sqlite-store';
import type { Db } from '@dude-devtools/sqlite-store';

/**
 * The Markdown mirror journal and its initial-sync cursor (32-SS3, Milestone 919 part B, PD-195; tables from device-store migrations 0009 and 0010). Pure persistence: no files, no network, no
 * clock (the caller supplies `now`). A row records where an item was last written, the SHA-256 of the exact text written there and the raw front matter beside it, never the text itself.
 * `local-only`: never synced, never in diagnostics, cleared by Clear data and Reset this device. A malformed entry is skipped (counted out), never thrown, like the watch journal.
 */

export const MIRROR_PAGE_MAX = 500;
const STATES: readonly string[] = MIRROR_JOURNAL_STATES;
const REASONS: readonly string[] = MIRROR_JOURNAL_REASONS;
const SHA_RE = /^[0-9a-f]{64}$/;

interface Row {
  device_id: string; grant_id: string; item_id: string; path: string; text_hash: string; front_matter: string | null; written_at: number; state: MirrorJournalState;
  reason: string | null; conflict_path: string | null; conflict_hash: string | null; base_body?: string | null;
}

const toRecord = (r: Row): MirrorJournalRecord => ({
  itemId: r.item_id, path: r.path, textHash: r.text_hash, frontMatterRaw: r.front_matter, writtenAt: r.written_at, state: r.state, reason: r.reason as MirrorJournalReason | null,
  conflictPath: r.conflict_path, conflictHash: r.conflict_hash,
});
/** The record WITH its base body (Milestone 920); `toRecord` alone never carries the key (page and plain lookup stay light). */
const toRecordWithBase = (r: Row): MirrorJournalRecord => ({ ...toRecord(r), baseBody: r.base_body ?? null });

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
  if (e.baseBody !== undefined && e.baseBody !== null && (typeof e.baseBody !== 'string' || e.baseBody.length > MIRROR_BASE_BODY_MAX_CHARS)) return false;
  return true;
}

/**
 * Upserts one item's row; one row per (device, grant, item), so a later write replaces it. `baseBody` undefined keeps the stored base, null clears it, a string sets it (Milestone 920).
 * Returns false for a malformed entry.
 */
export function recordMirrorEntry(db: Db, deviceId: string, grantId: string, entry: MirrorJournalRecord): boolean {
  if (!isValid(deviceId, grantId, entry)) return false;
  const keep = entry.baseBody === undefined;
  db.prepare(
    `INSERT INTO mirror_journal(device_id, grant_id, item_id, path, text_hash, front_matter, written_at, state, reason, conflict_path, conflict_hash, base_body) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(device_id, grant_id, item_id) DO UPDATE SET path = excluded.path, text_hash = excluded.text_hash, front_matter = excluded.front_matter, written_at = excluded.written_at,
       state = excluded.state, reason = excluded.reason, conflict_path = excluded.conflict_path, conflict_hash = excluded.conflict_hash${keep ? '' : ', base_body = excluded.base_body'}`,
  ).run(deviceId, grantId, entry.itemId, entry.path, entry.textHash, entry.frontMatterRaw, entry.writtenAt, entry.state, entry.reason, entry.conflictPath, entry.conflictHash, entry.baseBody ?? null);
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

/** The rows that exist for these item ids of a grant (at most 500 per call; an item with no row is simply absent). `withBase` adds each row's base body (Milestone 920). */
export function lookupMirrorEntries(db: Db, deviceId: string, grantId: string, itemIds: readonly string[], withBase = false): MirrorJournalRecord[] {
  const out: MirrorJournalRecord[] = [];
  const select = db.prepare('SELECT * FROM mirror_journal WHERE device_id = ? AND grant_id = ? AND item_id = ?');
  for (const itemId of itemIds.slice(0, MIRROR_PAGE_MAX)) {
    const row = getRow<Row>(select, deviceId, grantId, itemId);
    if (row !== undefined) out.push(withBase ? toRecordWithBase(row) : toRecord(row));
  }
  return out;
}

/** The row whose path equals this one, ignoring case; an exact-case match wins when several differ only by case. */
export function lookupMirrorPath(db: Db, deviceId: string, grantId: string, path: string): MirrorJournalRecord | null {
  const row = getRow<Row>(
    db.prepare('SELECT * FROM mirror_journal INDEXED BY mirror_journal_path WHERE device_id = ? AND grant_id = ? AND path = ? COLLATE NOCASE ORDER BY (path = ?) DESC, item_id LIMIT 1'), deviceId, grantId, path, path,
  );
  return row === undefined ? null : toRecordWithBase(row);
}

/** The rows for up to 200 relative paths, each matched case-insensitively through the index, with their base bodies; a row that several paths match is returned once, and a path with no row adds nothing. */
export function lookupMirrorPaths(db: Db, deviceId: string, grantId: string, paths: readonly string[]): MirrorJournalRecord[] {
  const select = db.prepare('SELECT * FROM mirror_journal INDEXED BY mirror_journal_path WHERE device_id = ? AND grant_id = ? AND path = ? COLLATE NOCASE ORDER BY (path = ?) DESC, item_id LIMIT 1');
  const seen = new Set<string>();
  const out: MirrorJournalRecord[] = [];
  for (const path of paths.slice(0, MIRROR_JOURNAL_BATCH_MAX)) {
    const row = getRow<Row>(select, deviceId, grantId, path, path);
    if (row === undefined || seen.has(row.item_id)) continue;
    seen.add(row.item_id);
    out.push(toRecordWithBase(row));
  }
  return out;
}

/** The `needs-attention` rows of a grant, newest write first (ties by item id), at most `limit` (1 to 200), and how many there are in all: data for the panel, never a sentence. */
export function attentionMirrorEntries(db: Db, deviceId: string, grantId: string, limit: number): { entries: MirrorAttentionEntry[]; total: number } {
  const size = Math.min(Math.max(1, Math.floor(limit)), MIRROR_ATTENTION_LIMIT_MAX);
  const rows = allRows<Row>(
    db.prepare("SELECT * FROM mirror_journal WHERE device_id = ? AND grant_id = ? AND state = 'needs-attention' ORDER BY written_at DESC, item_id LIMIT ?"), deviceId, grantId, size,
  );
  const total = getRow<{ n: number }>(db.prepare("SELECT COUNT(*) AS n FROM mirror_journal WHERE device_id = ? AND grant_id = ? AND state = 'needs-attention'"), deviceId, grantId)?.n ?? 0;
  return {
    entries: rows.map((r) => ({ itemId: r.item_id, path: r.path, reason: (r.reason ?? 'file-missing') as MirrorJournalReason, conflictPath: r.conflict_path, writtenAt: r.written_at })),
    total,
  };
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

/** Rows per state, `needs-attention` rows per reason (every reason present) and the newest write time of a grant (counts only: no path, no hash, no text). */
export function mirrorCounts(db: Db, deviceId: string, grantId: string): { byState: Record<MirrorJournalState, number>; byReason: Record<MirrorJournalReason, number>; lastWrittenAt: number | null } {
  const byState = Object.fromEntries(MIRROR_JOURNAL_STATES.map((s) => [s, 0])) as Record<MirrorJournalState, number>;
  const byReason = Object.fromEntries(MIRROR_JOURNAL_REASONS.map((r) => [r, 0])) as Record<MirrorJournalReason, number>;
  for (const r of allRows<{ state: MirrorJournalState; n: number }>(db.prepare('SELECT state, COUNT(*) AS n FROM mirror_journal WHERE device_id = ? AND grant_id = ? GROUP BY state'), deviceId, grantId)) byState[r.state] = r.n;
  for (const r of allRows<{ reason: MirrorJournalReason; n: number }>(
    db.prepare("SELECT reason, COUNT(*) AS n FROM mirror_journal WHERE device_id = ? AND grant_id = ? AND state = 'needs-attention' AND reason IS NOT NULL GROUP BY reason"), deviceId, grantId,
  )) byReason[r.reason] = r.n;
  const last = getRow<{ t: number | null }>(db.prepare('SELECT MAX(written_at) AS t FROM mirror_journal WHERE device_id = ? AND grant_id = ?'), deviceId, grantId)?.t ?? null;
  return { byState, byReason, lastWrittenAt: last };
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
