import type { Db } from '@dude-devtools/sqlite-store';
import type { SaveSphereImportGraphPause, SaveSphereImportGraphPhase } from '@dude-devtools/contracts/hub';

/** Plain SQL over the Graph import tables of migration 0025 (`import_graph_runs`, `import_graph_items`, `import_graph_requests`, `import_graph_versions`). No content is interpreted here. */
export interface GraphRunRow {
  runId: string;
  connectionId: string;
  accountKind: 'personal' | 'work';
  kind: 'onenote' | 'teams';
  includeInk: boolean;
  phase: SaveSphereImportGraphPhase;
  paused: SaveSphereImportGraphPause | null;
  chatId: string | null;
  fetchCursor: string | null;
  nextAttemptAt: number;
  backoffStep: number;
  slice: number;
  requests: number;
}

export type GraphItemKind = 'notebook' | 'group' | 'section' | 'page' | 'message';
export type GraphItemState = 'todo' | 'done' | 'failed' | 'skipped';

export interface GraphItemRow {
  ordinal: number;
  kind: GraphItemKind;
  remoteId: string;
  title: string;
  path: string[];
  version: string | null;
  state: GraphItemState;
  cursor: string | null;
  detail: string | null;
  payload: string | null;
}

interface RawRun {
  run_id: string; connection_id: string; account_kind: string; kind: string; include_ink: number; phase: string; paused: string | null; chat_id: string | null; fetch_cursor: string | null;
  next_attempt_at: number; backoff_step: number; slice: number; requests: number;
}
interface RawItem { ordinal: number; kind: string; remote_id: string; title: string; path_json: string; version: string | null; state: string; cursor: string | null; detail: string | null; payload: string | null }

const RUN_COLUMNS = 'run_id, connection_id, account_kind, kind, include_ink, phase, paused, chat_id, fetch_cursor, next_attempt_at, backoff_step, slice, requests';
const ITEM_COLUMNS = 'ordinal, kind, remote_id, title, path_json, version, state, cursor, detail, payload';

const runOf = (r: RawRun): GraphRunRow => ({
  runId: r.run_id, connectionId: r.connection_id, accountKind: r.account_kind as GraphRunRow['accountKind'], kind: r.kind as GraphRunRow['kind'], includeInk: r.include_ink === 1, phase: r.phase as SaveSphereImportGraphPhase,
  paused: r.paused as SaveSphereImportGraphPause | null, chatId: r.chat_id, fetchCursor: r.fetch_cursor, nextAttemptAt: Number(r.next_attempt_at), backoffStep: r.backoff_step, slice: r.slice, requests: Number(r.requests),
});

const pathOf = (json: string): string[] => { try { const v: unknown = JSON.parse(json); return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []; } catch { return []; } };

const itemOf = (r: RawItem): GraphItemRow => ({
  ordinal: r.ordinal, kind: r.kind as GraphItemKind, remoteId: r.remote_id, title: r.title, path: pathOf(r.path_json), version: r.version, state: r.state as GraphItemState, cursor: r.cursor, detail: r.detail, payload: r.payload,
});

export type GraphRunPatch = Partial<{
  phase: SaveSphereImportGraphPhase; paused: SaveSphereImportGraphPause | null; chatId: string | null; fetchCursor: string | null; nextAttemptAt: number; backoffStep: number; slice: number; requests: number;
}>;
const RUN_COLUMN_OF: Record<keyof GraphRunPatch, string> = {
  phase: 'phase', paused: 'paused', chatId: 'chat_id', fetchCursor: 'fetch_cursor', nextAttemptAt: 'next_attempt_at', backoffStep: 'backoff_step', slice: 'slice', requests: 'requests',
};

export interface GraphCounts {
  notebooks: number;
  sections: number;
  pages: number;
  pagesTodo: number;
  pagesDone: number;
  pagesFailed: number;
  pagesUnchanged: number;
  pagesNotFetched: number;
  messages: number;
  containersTodo: number;
}

export function createGraphImportStore(db: Db) {
  return {
    getRun: (runId: string): GraphRunRow | undefined => {
      const raw = db.prepare(`SELECT ${RUN_COLUMNS} FROM import_graph_runs WHERE run_id = ?`).get(runId) as RawRun | undefined;
      return raw === undefined ? undefined : runOf(raw);
    },
    /** Runs a job may still have to move: listing or fetching. */
    activeRuns: (): Array<GraphRunRow & { state: string; updatedAt: string }> =>
      (db.prepare(
        `SELECT g.${RUN_COLUMNS.split(', ').join(', g.')}, r.state AS run_state, r.updated_at AS run_updated FROM import_graph_runs g JOIN import_runs r ON r.id = g.run_id WHERE g.phase IN ('listing', 'fetching')`,
      ).all() as unknown as Array<RawRun & { run_state: string; run_updated: string }>).map((r) => ({ ...runOf(r), state: r.run_state, updatedAt: r.run_updated })),
    runState: (runId: string): string | undefined => (db.prepare('SELECT state FROM import_runs WHERE id = ?').get(runId) as { state: string } | undefined)?.state,
    insertRun: (row: Omit<GraphRunRow, 'paused' | 'chatId' | 'fetchCursor' | 'nextAttemptAt' | 'backoffStep' | 'slice' | 'requests'>, at: string): void => {
      db.prepare(
        'INSERT INTO import_graph_runs(run_id, connection_id, account_kind, kind, include_ink, phase, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(row.runId, row.connectionId, row.accountKind, row.kind, row.includeInk ? 1 : 0, row.phase, at, at);
    },
    updateRun: (runId: string, patch: GraphRunPatch, at: string): void => {
      const sets = ['updated_at = ?'];
      const params: Array<string | number | null> = [at];
      for (const [key, value] of Object.entries(patch)) {
        const column = RUN_COLUMN_OF[key as keyof GraphRunPatch];
        if (column === undefined) continue;
        sets.push(`${column} = ?`);
        params.push(value as string | number | null);
      }
      db.prepare(`UPDATE import_graph_runs SET ${sets.join(', ')} WHERE run_id = ?`).run(...params, runId);
    },
    addRequests: (runId: string, n: number): void => { db.prepare('UPDATE import_graph_runs SET requests = requests + ? WHERE run_id = ?').run(n, runId); },

    /** Adds work items (a duplicate kind and remote id is ignored). Returns how many were new. */
    addItems: (runId: string, items: ReadonlyArray<{ kind: GraphItemKind; remoteId: string; title?: string; path?: readonly string[]; version?: string | null; state?: GraphItemState; payload?: string | null }>): number => {
      const next = db.prepare('SELECT COALESCE(MAX(ordinal), -1) + 1 AS n FROM import_graph_items WHERE run_id = ?');
      const insert = db.prepare('INSERT OR IGNORE INTO import_graph_items(run_id, ordinal, kind, remote_id, title, path_json, version, state, payload) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)');
      let ordinal = Number((next.get(runId) as { n: number }).n);
      let added = 0;
      for (const item of items) {
        const result = insert.run(runId, ordinal, item.kind, item.remoteId.slice(0, 512), (item.title ?? '').slice(0, 1000), JSON.stringify(item.path ?? []), item.version ?? null, item.state ?? 'todo', item.payload ?? null);
        if (Number(result.changes) > 0) { ordinal += 1; added += 1; }
      }
      return added;
    },
    nextContainer: (runId: string): GraphItemRow | undefined => {
      const raw = db.prepare(`SELECT ${ITEM_COLUMNS} FROM import_graph_items WHERE run_id = ? AND kind IN ('notebook', 'group', 'section') AND state = 'todo' ORDER BY ordinal LIMIT 1`).get(runId) as RawItem | undefined;
      return raw === undefined ? undefined : itemOf(raw);
    },
    nextPage: (runId: string): GraphItemRow | undefined => {
      const raw = db.prepare(`SELECT ${ITEM_COLUMNS} FROM import_graph_items WHERE run_id = ? AND kind = 'page' AND state = 'todo' ORDER BY ordinal LIMIT 1`).get(runId) as RawItem | undefined;
      return raw === undefined ? undefined : itemOf(raw);
    },
    pages: (runId: string): GraphItemRow[] => (db.prepare(`SELECT ${ITEM_COLUMNS} FROM import_graph_items WHERE run_id = ? AND kind = 'page' ORDER BY ordinal`).all(runId) as unknown as RawItem[]).map(itemOf),
    /** Messages, oldest first by their own time (an ISO instant in the payload), then by the order they were read. */
    messages: (runId: string): GraphItemRow[] => (db.prepare(`SELECT ${ITEM_COLUMNS} FROM import_graph_items WHERE run_id = ? AND kind = 'message' ORDER BY ordinal`).all(runId) as unknown as RawItem[]).map(itemOf),
    updateItem: (runId: string, ordinal: number, patch: { state?: GraphItemState; cursor?: string | null; detail?: string | null; payload?: string | null }): boolean => {
      const sets: string[] = [];
      const params: Array<string | null> = [];
      if (patch.state !== undefined) { sets.push('state = ?'); params.push(patch.state); }
      if (patch.cursor !== undefined) { sets.push('cursor = ?'); params.push(patch.cursor); }
      if (patch.detail !== undefined) { sets.push('detail = ?'); params.push(patch.detail); }
      if (patch.payload !== undefined) { sets.push('payload = ?'); params.push(patch.payload); }
      if (sets.length === 0) return false;
      // Only a work item still `todo` moves: a page the owner finished early (`skipped`) is never revived by a slice that was running.
      return Number(db.prepare(`UPDATE import_graph_items SET ${sets.join(', ')} WHERE run_id = ? AND ordinal = ? AND state = 'todo'`).run(...params, runId, ordinal).changes) > 0;
    },
    counts: (runId: string): GraphCounts => {
      const rows = db.prepare('SELECT kind, state, detail, COUNT(*) AS n FROM import_graph_items WHERE run_id = ? GROUP BY kind, state, detail').all(runId) as unknown as Array<{ kind: GraphItemKind; state: GraphItemState; detail: string | null; n: number }>;
      const c: GraphCounts = { notebooks: 0, sections: 0, pages: 0, pagesTodo: 0, pagesDone: 0, pagesFailed: 0, pagesUnchanged: 0, pagesNotFetched: 0, messages: 0, containersTodo: 0 };
      for (const r of rows) {
        const n = Number(r.n);
        if (r.kind === 'notebook') c.notebooks += n;
        if (r.kind === 'section' || r.kind === 'group') c.sections += n;
        if (r.kind === 'message') c.messages += n;
        if (r.kind !== 'page' && r.kind !== 'message' && r.state === 'todo') c.containersTodo += n;
        if (r.kind !== 'page') continue;
        c.pages += n;
        if (r.state === 'todo') c.pagesTodo += n;
        else if (r.state === 'done') c.pagesDone += n;
        else if (r.state === 'failed') c.pagesFailed += n;
        else if (r.detail === 'unchanged') c.pagesUnchanged += n;
        else c.pagesNotFetched += n;
      }
      return c;
    },
    /** Marks every page whose last-modified time matches the version the last COMMITTED import of it recorded (and whose item still exists) as `skipped: unchanged`. Returns how many. */
    markUnchanged: (runId: string, sourceKind: string): number => Number(db.prepare(
      `UPDATE import_graph_items SET state = 'skipped', detail = 'unchanged'
       WHERE run_id = ? AND kind = 'page' AND state = 'todo' AND version IS NOT NULL
         AND EXISTS (SELECT 1 FROM import_graph_versions v JOIN import_sources s ON s.source_kind = v.source_kind AND s.source_id = v.source_id
                     WHERE v.source_kind = ? AND v.source_id = import_graph_items.remote_id AND v.version = import_graph_items.version)`,
    ).run(runId, sourceKind).changes),
    /** Records the version of every page a commit handled (created, new version or unchanged). Call while the staged rows still exist. */
    recordVersions: (runId: string, sourceKind: string, at: string): number => Number(db.prepare(
      `INSERT INTO import_graph_versions(source_kind, source_id, version, updated_at)
       SELECT ?, g.remote_id, g.version, ? FROM import_graph_items g JOIN import_staged_items s ON s.run_id = g.run_id AND s.source_id = g.remote_id
       WHERE g.run_id = ? AND g.kind = 'page' AND g.state = 'done' AND g.version IS NOT NULL AND s.state IN ('created', 'versioned', 'unchanged')
       ON CONFLICT(source_kind, source_id) DO UPDATE SET version = excluded.version, updated_at = excluded.updated_at`,
    ).run(sourceKind, at, runId).changes),
    clearPayloads: (runId: string): void => { db.prepare('UPDATE import_graph_items SET payload = NULL WHERE run_id = ?').run(runId); },
    deleteItems: (runId: string): void => { db.prepare('DELETE FROM import_graph_items WHERE run_id = ?').run(runId); },
    deleteRun: (runId: string): void => { db.prepare('DELETE FROM import_graph_runs WHERE run_id = ?').run(runId); },

    /** The throttle ledger of a connection: request instants of the last hour, and one more request. */
    ledger: (connectionId: string, since: number): number[] => (db.prepare('SELECT at FROM import_graph_requests WHERE connection_id = ? AND at > ? ORDER BY at').all(connectionId, since) as unknown as Array<{ at: number }>).map((r) => Number(r.at)),
    recordRequest: (connectionId: string, at: number): void => { db.prepare('INSERT INTO import_graph_requests(connection_id, at) VALUES(?, ?)').run(connectionId, at); },
    pruneLedger: (before: number): void => { db.prepare('DELETE FROM import_graph_requests WHERE at <= ?').run(before); },
  };
}

export type GraphImportStore = ReturnType<typeof createGraphImportStore>;
