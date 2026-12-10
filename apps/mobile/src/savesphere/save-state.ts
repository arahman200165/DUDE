import type { SaveState } from '@dude-devtools/savesphere/save-state';
import type { SqlConnection } from '../storage/sql';

/**
 * Save state per item for the editor and every list (32-SS2, Milestone 880, PD-164). The replica is a "replica" client in the sense of `reduceSaveState`: an
 * edit is `locally-saved` the moment it is durable here, `pending-upload` while a push that carries it is in flight, `saved-to-hub` once the Hub acknowledged
 * everything, and `failed` while the Hub refused something the owner has not dismissed. These are read from the rows (outbox, document log, item sync state), so
 * they survive a restart and a crash with no in-memory state; the pure mapping is `saveStateOf`.
 */

export interface SaveCounts {
  /** Operations and document updates waiting for their first attempt (or put back after a failed push). */
  pending: number;
  /** Operations and document updates claimed by a push that has not answered. */
  inflight: number;
  /** Refused for good by the Hub and not dismissed (rejected operations, parked document updates, a refused create). */
  failed: number;
}

/** The closed PD-164 vocabulary, spelled as `SAVE_STATES` in `@dude-devtools/savesphere`. */
export function saveStateOf(counts: SaveCounts): SaveState {
  if (counts.failed > 0) return 'failed';
  if (counts.inflight > 0) return 'pending-upload';
  if (counts.pending > 0) return 'locally-saved';
  return 'saved-to-hub';
}

export interface ItemSaveRow {
  itemId: string;
  state: SaveState;
  outstanding: number;
  conflict: boolean;
  error: string | null;
}

const CHUNK = 400;

interface Tally extends SaveCounts { conflict: number; error: string | null }
const emptyTally = (): Tally => ({ pending: 0, inflight: 0, failed: 0, conflict: 0, error: null });

async function collect(db: SqlConnection, itemIds: readonly string[] | null): Promise<Map<string, Tally>> {
  const tallies = new Map<string, Tally>();
  const at = (id: string): Tally => tallies.get(id) ?? tallies.set(id, emptyTally()).get(id)!;
  const run = async (ids: readonly string[] | null): Promise<void> => {
    const where = ids === null ? '' : ` AND item_id IN (${ids.map(() => '?').join(', ')})`;
    const params = ids ?? [];
    for (const r of await db.all<{ item_id: string; state: string; n: number; message: string | null }>(
      `SELECT item_id, state, COUNT(*) AS n, MAX(message) AS message FROM outbox_ops WHERE item_id IS NOT NULL AND state IN ('pending', 'inflight', 'rejected', 'conflict')${where} GROUP BY item_id, state`,
      ...params,
    )) {
      const t = at(r.item_id);
      if (r.state === 'pending') t.pending += r.n;
      else if (r.state === 'inflight') t.inflight += r.n;
      else if (r.state === 'rejected') { t.failed += r.n; t.error = r.message ?? t.error; } else t.conflict += r.n;
    }
    for (const r of await db.all<{ item_id: string; state: string; n: number }>(
      `SELECT item_id, state, COUNT(*) AS n FROM doc_pending WHERE 1 = 1${where} GROUP BY item_id, state`, ...params,
    )) {
      const t = at(r.item_id);
      if (r.state === 'pending') t.pending += r.n;
      else if (r.state === 'inflight') t.inflight += r.n;
      else t.failed += r.n;
    }
    for (const r of await db.all<{ item_id: string; sync_state: string }>(
      `SELECT item_id, sync_state FROM items WHERE sync_state != 'synced'${where}`, ...params,
    )) {
      const t = at(r.item_id);
      // A refused create keeps its row as `failed`; a `pending` row with no live operation is still the owner's unconfirmed work.
      if (r.sync_state === 'failed' && t.failed === 0) t.failed = 1;
      else if (r.sync_state === 'pending' && t.pending + t.inflight + t.failed === 0) t.pending = 1;
    }
    for (const r of await db.all<{ item_id: string; last_error: string }>(`SELECT item_id, last_error FROM docs WHERE last_error IS NOT NULL${where}`, ...params)) {
      const t = tallies.get(r.item_id);
      if (t !== undefined && t.failed > 0 && t.error === null) t.error = r.last_error;
    }
  };
  if (itemIds === null) await run(null);
  else for (let i = 0; i < itemIds.length; i += CHUNK) await run(itemIds.slice(i, i + CHUNK));
  return tallies;
}

const toRow = (itemId: string, t: Tally): ItemSaveRow => ({
  itemId, state: saveStateOf(t), outstanding: t.pending + t.inflight + t.failed, conflict: t.conflict > 0, error: t.failed > 0 ? (t.error ?? 'The Hub did not accept this change.').slice(0, 300) : null,
});

/** One row per requested id (settled ones included), or, with no ids, one row per item that is not settled (a change in flight, a failure or a conflict record), at most `limit`. */
export async function itemSaveStates(db: SqlConnection, itemIds?: readonly string[], limit = 500): Promise<ItemSaveRow[]> {
  if (itemIds !== undefined) {
    const tallies = await collect(db, itemIds);
    return itemIds.map((id) => toRow(id, tallies.get(id) ?? emptyTally()));
  }
  const rows: ItemSaveRow[] = [];
  for (const [id, t] of await collect(db, null)) {
    if (t.pending + t.inflight + t.failed + t.conflict === 0) continue;
    rows.push(toRow(id, t));
    if (rows.length >= limit) break;
  }
  return rows;
}

export interface SaveSummary { state: SaveState; outstanding: number; failed: number; conflicts: number }

/** The whole replica's save state: `failed` beats `pending-upload` beats `locally-saved` beats `saved-to-hub`; counts are operations and document updates. */
export async function saveSummary(db: SqlConnection): Promise<SaveSummary> {
  const totals: SaveCounts = { pending: 0, inflight: 0, failed: 0 };
  let conflicts = 0;
  for (const r of await db.all<{ state: string; n: number }>("SELECT state, COUNT(*) AS n FROM outbox_ops WHERE state IN ('pending', 'inflight', 'rejected', 'conflict') GROUP BY state")) {
    if (r.state === 'pending') totals.pending += r.n;
    else if (r.state === 'inflight') totals.inflight += r.n;
    else if (r.state === 'rejected') totals.failed += r.n;
    else conflicts += r.n;
  }
  for (const r of await db.all<{ state: string; n: number }>('SELECT state, COUNT(*) AS n FROM doc_pending GROUP BY state')) {
    if (r.state === 'pending') totals.pending += r.n;
    else if (r.state === 'inflight') totals.inflight += r.n;
    else totals.failed += r.n;
  }
  const refused = (await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM items WHERE sync_state = 'failed'"))?.n ?? 0;
  if (refused > 0 && totals.failed === 0) totals.failed = refused;
  return { state: saveStateOf(totals), outstanding: totals.pending + totals.inflight + totals.failed, failed: totals.failed, conflicts };
}
