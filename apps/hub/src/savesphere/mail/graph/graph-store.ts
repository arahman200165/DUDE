import { createHash } from 'node:crypto';
import type { Db } from '@dude-devtools/sqlite-store';
import type { GraphAccountKind, GraphAuthority, GraphConnectionError, GraphConnectionState, GraphPollCounts, GraphTeamsError } from '@dude-devtools/contracts/hub';

/**
 * The Microsoft Graph connection records (32-SS3, Milestone 908, migration 0021): plain SQL over `mail_graph_connections`. No secret is here (the refresh token is in the secret store) and no address: the account
 * is a SHA-256 of the provider, the tenant and the account's object id, plus a masked hint for the owner's screen.
 */
export interface GraphConnectionRow {
  id: string;
  accountHash: string;
  accountHint: string;
  accountKind: GraphAccountKind;
  tenantId: string;
  authority: GraphAuthority;
  clientId: string;
  employerAck: boolean;
  folderId: string | null;
  folderName: string | null;
  category: string | null;
  sinceAt: string | null;
  deltaLink: string | null;
  syncCursor: string | null;
  mailHw: string | null;
  chatScope: boolean;
  teams: boolean;
  teamsChatId: string | null;
  teamsHw: string | null;
  teamsError: GraphTeamsError | null;
  enabled: boolean;
  state: GraphConnectionState;
  lastError: GraphConnectionError | null;
  failures: number;
  nextPollAt: string | null;
  lastPollAt: string | null;
  lastOkAt: string | null;
  lastCounts: GraphPollCounts | null;
  linkedAt: string;
}

interface RawRow {
  id: string; account_hash: string; account_hint: string; account_kind: string; tenant_id: string; authority: string; client_id: string; employer_ack: number; folder_id: string | null; folder_name: string | null;
  category: string | null; since_at: string | null; delta_link: string | null; sync_cursor: string | null; mail_hw: string | null; chat_scope: number; teams: number; teams_chat_id: string | null; teams_hw: string | null;
  teams_error: string | null; enabled: number; state: string; last_error: string | null; failures: number; next_poll_at: string | null; last_poll_at: string | null; last_ok_at: string | null;
  last_counts_json: string | null; linked_at: string;
}

const COLUMNS = 'id, account_hash, account_hint, account_kind, tenant_id, authority, client_id, employer_ack, folder_id, folder_name, category, since_at, delta_link, sync_cursor, mail_hw, chat_scope, teams, teams_chat_id, teams_hw, teams_error, enabled, state, last_error, failures, next_poll_at, last_poll_at, last_ok_at, last_counts_json, linked_at';

function countsOf(json: string | null): GraphPollCounts | null {
  if (json === null) return null;
  try { return JSON.parse(json) as GraphPollCounts; } catch { return null; }
}

const rowOf = (raw: RawRow): GraphConnectionRow => ({
  id: raw.id, accountHash: raw.account_hash, accountHint: raw.account_hint, accountKind: raw.account_kind as GraphAccountKind, tenantId: raw.tenant_id, authority: raw.authority as GraphAuthority, clientId: raw.client_id,
  employerAck: raw.employer_ack === 1, folderId: raw.folder_id, folderName: raw.folder_name, category: raw.category, sinceAt: raw.since_at, deltaLink: raw.delta_link, syncCursor: raw.sync_cursor, mailHw: raw.mail_hw,
  chatScope: raw.chat_scope === 1, teams: raw.teams === 1, teamsChatId: raw.teams_chat_id, teamsHw: raw.teams_hw, teamsError: raw.teams_error as GraphTeamsError | null, enabled: raw.enabled === 1,
  state: raw.state as GraphConnectionState, lastError: raw.last_error as GraphConnectionError | null, failures: raw.failures, nextPollAt: raw.next_poll_at, lastPollAt: raw.last_poll_at, lastOkAt: raw.last_ok_at,
  lastCounts: countsOf(raw.last_counts_json), linkedAt: raw.linked_at,
});

/** The hash the Hub keeps instead of an address: SHA-256 of the provider, the tenant and the account's object id (stable across an address change, never reusable as another provider's id). */
export const graphAccountHashOf = (tenantId: string, objectId: string): string => createHash('sha256').update(`graph:${tenantId.toLowerCase()}:${objectId.toLowerCase()}`).digest('hex');

export interface GraphInsert {
  id: string; accountHash: string; accountHint: string; accountKind: GraphAccountKind; tenantId: string; authority: GraphAuthority; clientId: string; employerAck: boolean;
  folderId: string | null; folderName: string | null; category: string | null; sinceAt: string | null; chatScope: boolean; teams: boolean; teamsHw: string | null; at: string;
}

export type GraphPatch = Partial<{
  accountHint: string; accountKind: GraphAccountKind; tenantId: string; authority: GraphAuthority; clientId: string; employerAck: boolean; folderId: string | null; folderName: string | null; category: string | null;
  sinceAt: string | null; deltaLink: string | null; syncCursor: string | null; mailHw: string | null; chatScope: boolean; teams: boolean; teamsChatId: string | null; teamsHw: string | null;
  teamsError: GraphTeamsError | null; enabled: boolean; state: GraphConnectionState; lastError: GraphConnectionError | null; failures: number; nextPollAt: string | null; lastPollAt: string | null;
  lastOkAt: string | null; lastCounts: GraphPollCounts | null; linkedAt: string;
}>;

export interface GraphStore {
  list(): GraphConnectionRow[];
  get(id: string): GraphConnectionRow | undefined;
  findByAccount(accountHash: string): GraphConnectionRow | undefined;
  count(): number;
  insert(row: GraphInsert): void;
  /** Applies a partial update (`updated_at` always moves). */
  update(id: string, patch: GraphPatch, at: string): void;
  delete(id: string): boolean;
}

const COLUMN_OF: Record<keyof GraphPatch, string> = {
  accountHint: 'account_hint', accountKind: 'account_kind', tenantId: 'tenant_id', authority: 'authority', clientId: 'client_id', employerAck: 'employer_ack', folderId: 'folder_id', folderName: 'folder_name',
  category: 'category', sinceAt: 'since_at', deltaLink: 'delta_link', syncCursor: 'sync_cursor', mailHw: 'mail_hw', chatScope: 'chat_scope', teams: 'teams', teamsChatId: 'teams_chat_id', teamsHw: 'teams_hw',
  teamsError: 'teams_error', enabled: 'enabled', state: 'state', lastError: 'last_error', failures: 'failures', nextPollAt: 'next_poll_at', lastPollAt: 'last_poll_at', lastOkAt: 'last_ok_at',
  lastCounts: 'last_counts_json', linkedAt: 'linked_at',
};
const BOOLEANS: ReadonlySet<string> = new Set(['employerAck', 'chatScope', 'teams', 'enabled']);

export function createGraphStore(db: Db): GraphStore {
  return {
    list: () => (db.prepare(`SELECT ${COLUMNS} FROM mail_graph_connections ORDER BY linked_at, id`).all() as unknown as RawRow[]).map(rowOf),
    get: (id) => {
      const raw = db.prepare(`SELECT ${COLUMNS} FROM mail_graph_connections WHERE id = ?`).get(id) as RawRow | undefined;
      return raw === undefined ? undefined : rowOf(raw);
    },
    findByAccount: (accountHash) => {
      const raw = db.prepare(`SELECT ${COLUMNS} FROM mail_graph_connections WHERE account_hash = ?`).get(accountHash) as RawRow | undefined;
      return raw === undefined ? undefined : rowOf(raw);
    },
    count: () => Number((db.prepare('SELECT COUNT(*) AS n FROM mail_graph_connections').get() as { n: number }).n),
    insert: (r) => {
      db.prepare(
        `INSERT INTO mail_graph_connections(id, account_hash, account_hint, account_kind, tenant_id, authority, client_id, employer_ack, folder_id, folder_name, category, since_at, chat_scope, teams, teams_hw, linked_at, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(r.id, r.accountHash, r.accountHint, r.accountKind, r.tenantId, r.authority, r.clientId, r.employerAck ? 1 : 0, r.folderId, r.folderName, r.category, r.sinceAt, r.chatScope ? 1 : 0, r.teams ? 1 : 0, r.teamsHw, r.at, r.at);
    },
    update: (id, patch, at) => {
      const sets: string[] = ['updated_at = ?'];
      const params: Array<string | number | null> = [at];
      for (const [key, value] of Object.entries(patch)) {
        const column = COLUMN_OF[key as keyof GraphPatch];
        if (column === undefined) continue;
        sets.push(`${column} = ?`);
        params.push(BOOLEANS.has(key) ? (value === true ? 1 : 0) : key === 'lastCounts' ? (value === null ? null : JSON.stringify(value)) : (value as string | number | null));
      }
      db.prepare(`UPDATE mail_graph_connections SET ${sets.join(', ')} WHERE id = ?`).run(...params, id);
    },
    delete: (id) => Number(db.prepare('DELETE FROM mail_graph_connections WHERE id = ?').run(id).changes) > 0,
  };
}
