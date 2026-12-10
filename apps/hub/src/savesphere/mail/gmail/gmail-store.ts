import { createHash } from 'node:crypto';
import type { Db } from '@dude-devtools/sqlite-store';
import type { GmailConnectionError, GmailConnectionState, GmailPollCounts } from '@dude-devtools/contracts/hub';

/**
 * The Gmail connection records (32-SS3, Milestone 907, migration 0020): plain SQL over `mail_connections` and `mail_gmail_threads`. No secret is here (the refresh token is in the secret store) and
 * no address: the account is a SHA-256 of the lower-cased address plus a masked hint for the owner's screen.
 */
export interface ConnectionRow {
  id: string;
  accountHash: string;
  accountHint: string;
  labelName: string;
  labelId: string | null;
  historyId: string | null;
  syncCursor: string | null;
  enabled: boolean;
  state: GmailConnectionState;
  lastError: GmailConnectionError | null;
  failures: number;
  nextPollAt: string | null;
  lastPollAt: string | null;
  lastOkAt: string | null;
  lastCounts: GmailPollCounts | null;
  linkedAt: string;
}

interface RawRow {
  id: string; account_hash: string; account_hint: string; label_name: string; label_id: string | null; history_id: string | null; sync_cursor: string | null; enabled: number; state: string;
  last_error: string | null; failures: number; next_poll_at: string | null; last_poll_at: string | null; last_ok_at: string | null; last_counts_json: string | null; linked_at: string;
}

const COLUMNS = 'id, account_hash, account_hint, label_name, label_id, history_id, sync_cursor, enabled, state, last_error, failures, next_poll_at, last_poll_at, last_ok_at, last_counts_json, linked_at';

function countsOf(json: string | null): GmailPollCounts | null {
  if (json === null) return null;
  try {
    const parsed = JSON.parse(json) as GmailPollCounts;
    return parsed;
  } catch { return null; }
}

const rowOf = (raw: RawRow): ConnectionRow => ({
  id: raw.id, accountHash: raw.account_hash, accountHint: raw.account_hint, labelName: raw.label_name, labelId: raw.label_id, historyId: raw.history_id, syncCursor: raw.sync_cursor,
  enabled: raw.enabled === 1, state: raw.state as GmailConnectionState, lastError: raw.last_error as GmailConnectionError | null, failures: raw.failures, nextPollAt: raw.next_poll_at,
  lastPollAt: raw.last_poll_at, lastOkAt: raw.last_ok_at, lastCounts: countsOf(raw.last_counts_json), linkedAt: raw.linked_at,
});

/** The hash the Hub keeps instead of an address: SHA-256 of the lower-cased address, prefixed with the provider so it is not reusable as another provider's id. */
export const accountHashOf = (provider: 'gmail', address: string): string => createHash('sha256').update(`${provider}:${address.trim().toLowerCase()}`).digest('hex');

/** `a***@example.com`: the first character of the local part and the domain, for the owner's own screen. */
export function maskAddress(address: string): string {
  const at = address.lastIndexOf('@');
  if (at < 1) return '***';
  return `${address.slice(0, 1)}***${address.slice(at)}`.slice(0, 320);
}

export interface GmailStore {
  list(): ConnectionRow[];
  get(id: string): ConnectionRow | undefined;
  findByAccount(accountHash: string): ConnectionRow | undefined;
  count(): number;
  insert(row: { id: string; accountHash: string; accountHint: string; labelName: string; at: string }): void;
  /** Applies a partial update (`updated_at` always moves). */
  update(id: string, patch: Partial<{
    accountHint: string; linkedAt: string; labelName: string; labelId: string | null; historyId: string | null; syncCursor: string | null; enabled: boolean; state: GmailConnectionState;
    lastError: GmailConnectionError | null; failures: number; nextPollAt: string | null; lastPollAt: string | null; lastOkAt: string | null; lastCounts: GmailPollCounts | null;
  }>, at: string): void;
  delete(id: string): boolean;
  hasThread(connectionId: string, threadId: string): boolean;
  addThread(connectionId: string, threadId: string, at: string): void;
  /** Tracked thread ids after `after` in id order (a stable keyset for the re-sync walk). */
  threadIdsAfter(connectionId: string, after: string, limit: number): string[];
  pruneThreads(connectionId: string, keep: number): void;
}

const COLUMN_OF: Record<string, string> = {
  accountHint: 'account_hint', linkedAt: 'linked_at', labelName: 'label_name', labelId: 'label_id', historyId: 'history_id', syncCursor: 'sync_cursor', enabled: 'enabled', state: 'state', lastError: 'last_error', failures: 'failures',
  nextPollAt: 'next_poll_at', lastPollAt: 'last_poll_at', lastOkAt: 'last_ok_at', lastCounts: 'last_counts_json',
};

export function createGmailStore(db: Db): GmailStore {
  return {
    list: () => (db.prepare(`SELECT ${COLUMNS} FROM mail_connections WHERE provider = 'gmail' ORDER BY linked_at, id`).all() as unknown as RawRow[]).map(rowOf),
    get: (id) => {
      const raw = db.prepare(`SELECT ${COLUMNS} FROM mail_connections WHERE id = ? AND provider = 'gmail'`).get(id) as RawRow | undefined;
      return raw === undefined ? undefined : rowOf(raw);
    },
    findByAccount: (accountHash) => {
      const raw = db.prepare(`SELECT ${COLUMNS} FROM mail_connections WHERE provider = 'gmail' AND account_hash = ?`).get(accountHash) as RawRow | undefined;
      return raw === undefined ? undefined : rowOf(raw);
    },
    count: () => Number((db.prepare("SELECT COUNT(*) AS n FROM mail_connections WHERE provider = 'gmail'").get() as { n: number }).n),
    insert: (row) => {
      db.prepare("INSERT INTO mail_connections(id, provider, account_hash, account_hint, label_name, linked_at, updated_at) VALUES(?, 'gmail', ?, ?, ?, ?, ?)")
        .run(row.id, row.accountHash, row.accountHint, row.labelName, row.at, row.at);
    },
    update: (id, patch, at) => {
      const sets: string[] = ['updated_at = ?'];
      const params: Array<string | number | null> = [at];
      for (const [key, value] of Object.entries(patch)) {
        const column = COLUMN_OF[key];
        if (column === undefined) continue;
        sets.push(`${column} = ?`);
        params.push(key === 'enabled' ? (value === true ? 1 : 0) : key === 'lastCounts' ? (value === null ? null : JSON.stringify(value)) : (value as string | number | null));
      }
      db.prepare(`UPDATE mail_connections SET ${sets.join(', ')} WHERE id = ?`).run(...params, id);
    },
    delete: (id) => Number(db.prepare('DELETE FROM mail_connections WHERE id = ?').run(id).changes) > 0,
    hasThread: (connectionId, threadId) => db.prepare('SELECT 1 AS x FROM mail_gmail_threads WHERE connection_id = ? AND thread_id = ?').get(connectionId, threadId) !== undefined,
    addThread: (connectionId, threadId, at) => {
      db.prepare('INSERT INTO mail_gmail_threads(connection_id, thread_id, seen_at) VALUES(?, ?, ?) ON CONFLICT(connection_id, thread_id) DO UPDATE SET seen_at = excluded.seen_at').run(connectionId, threadId, at);
    },
    threadIdsAfter: (connectionId, after, limit) => (db.prepare('SELECT thread_id FROM mail_gmail_threads WHERE connection_id = ? AND thread_id > ? ORDER BY thread_id LIMIT ?').all(connectionId, after, limit) as Array<{ thread_id: string }>).map((r) => r.thread_id),
    pruneThreads: (connectionId, keep) => {
      db.prepare(
        `DELETE FROM mail_gmail_threads WHERE connection_id = ? AND thread_id NOT IN (SELECT thread_id FROM mail_gmail_threads WHERE connection_id = ? ORDER BY seen_at DESC, thread_id LIMIT ?)`,
      ).run(connectionId, connectionId, keep);
    },
  };
}
