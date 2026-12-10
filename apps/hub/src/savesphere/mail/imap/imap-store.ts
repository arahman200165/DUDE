import { createHash } from 'node:crypto';
import type { Db } from '@dude-devtools/sqlite-store';
import type { ImapConnectionError, ImapConnectionState, ImapPollCounts } from '@dude-devtools/contracts/hub';

/**
 * The IMAP connection records (32-SS3, Milestone 909, migration 0022): plain SQL over `mail_imap_connections`. THE PASSWORD IS NOT HERE (it is in the secret store). The user name is kept (the login needs
 * it) and is never put in a view: `usernameHint` is it masked.
 */
export type ImapStoredSecurity = 'tls' | 'starttls';
export type ImapWalk = 'initial' | 'incremental' | 'resync';

export interface ImapConnectionRow {
  id: string;
  accountHash: string;
  host: string;
  port: number;
  security: ImapStoredSecurity;
  username: string;
  usernameHint: string;
  allowSelfSigned: boolean;
  folder: string;
  uidValidity: number | null;
  lastUid: number;
  walk: ImapWalk;
  enabled: boolean;
  state: ImapConnectionState;
  lastError: ImapConnectionError | null;
  failures: number;
  nextPollAt: string | null;
  lastPollAt: string | null;
  lastOkAt: string | null;
  lastCounts: ImapPollCounts | null;
  linkedAt: string;
}

interface RawRow {
  id: string; account_hash: string; host: string; port: number; security: string; username: string; username_hint: string; allow_self_signed: number; folder: string; uidvalidity: number | null;
  last_uid: number; walk: string; enabled: number; state: string; last_error: string | null; failures: number; next_poll_at: string | null; last_poll_at: string | null; last_ok_at: string | null;
  last_counts_json: string | null; linked_at: string;
}

const COLUMNS = 'id, account_hash, host, port, security, username, username_hint, allow_self_signed, folder, uidvalidity, last_uid, walk, enabled, state, last_error, failures, next_poll_at, last_poll_at, last_ok_at, last_counts_json, linked_at';

function countsOf(json: string | null): ImapPollCounts | null {
  if (json === null) return null;
  try { return JSON.parse(json) as ImapPollCounts; } catch { return null; }
}

const rowOf = (raw: RawRow): ImapConnectionRow => ({
  id: raw.id, accountHash: raw.account_hash, host: raw.host, port: Number(raw.port), security: raw.security as ImapStoredSecurity, username: raw.username, usernameHint: raw.username_hint,
  allowSelfSigned: raw.allow_self_signed === 1, folder: raw.folder, uidValidity: raw.uidvalidity === null ? null : Number(raw.uidvalidity), lastUid: Number(raw.last_uid), walk: raw.walk as ImapWalk,
  enabled: raw.enabled === 1, state: raw.state as ImapConnectionState, lastError: raw.last_error as ImapConnectionError | null, failures: Number(raw.failures), nextPollAt: raw.next_poll_at,
  lastPollAt: raw.last_poll_at, lastOkAt: raw.last_ok_at, lastCounts: countsOf(raw.last_counts_json), linkedAt: raw.linked_at,
});

/** The hash the Hub matches an account by: SHA-256 of the provider, host, port and lower-cased user name (the password is never part of it). */
export const imapAccountHashOf = (host: string, port: number, username: string): string =>
  createHash('sha256').update(`imap:${host.toLowerCase()}:${port}:${username.toLowerCase()}`).digest('hex');

/** A user name with all but its first character masked: `alice` is `a***`, `alice@example.com` is `a***@example.com`. */
export function maskUsername(username: string): string {
  const at = username.lastIndexOf('@');
  const first = Array.from(username)[0] ?? '*';
  return (at > 0 ? `${first}***${username.slice(at)}` : `${first}***`).slice(0, 320);
}

export interface ImapInsert {
  id: string; accountHash: string; host: string; port: number; security: ImapStoredSecurity; username: string; usernameHint: string; allowSelfSigned: boolean; folder: string;
  uidValidity: number | null; lastUid: number; at: string;
}

export type ImapPatch = Partial<{
  host: string; port: number; security: ImapStoredSecurity; username: string; usernameHint: string; allowSelfSigned: boolean; folder: string; uidValidity: number | null; lastUid: number; walk: ImapWalk;
  enabled: boolean; state: ImapConnectionState; lastError: ImapConnectionError | null; failures: number; nextPollAt: string | null; lastPollAt: string | null; lastOkAt: string | null;
  lastCounts: ImapPollCounts | null; linkedAt: string;
}>;

export interface ImapStore {
  list(): ImapConnectionRow[];
  get(id: string): ImapConnectionRow | undefined;
  findByAccount(accountHash: string): ImapConnectionRow | undefined;
  count(): number;
  insert(row: ImapInsert): void;
  /** Applies a partial update (`updated_at` always moves). */
  update(id: string, patch: ImapPatch, at: string): void;
  delete(id: string): boolean;
}

const COLUMN_OF: Record<keyof ImapPatch, string> = {
  host: 'host', port: 'port', security: 'security', username: 'username', usernameHint: 'username_hint', allowSelfSigned: 'allow_self_signed', folder: 'folder', uidValidity: 'uidvalidity', lastUid: 'last_uid',
  walk: 'walk', enabled: 'enabled', state: 'state', lastError: 'last_error', failures: 'failures', nextPollAt: 'next_poll_at', lastPollAt: 'last_poll_at', lastOkAt: 'last_ok_at',
  lastCounts: 'last_counts_json', linkedAt: 'linked_at',
};
const BOOLEANS: ReadonlySet<string> = new Set(['allowSelfSigned', 'enabled']);

export function createImapStore(db: Db): ImapStore {
  return {
    list: () => (db.prepare(`SELECT ${COLUMNS} FROM mail_imap_connections ORDER BY linked_at, id`).all() as unknown as RawRow[]).map(rowOf),
    get: (id) => {
      const raw = db.prepare(`SELECT ${COLUMNS} FROM mail_imap_connections WHERE id = ?`).get(id) as RawRow | undefined;
      return raw === undefined ? undefined : rowOf(raw);
    },
    findByAccount: (accountHash) => {
      const raw = db.prepare(`SELECT ${COLUMNS} FROM mail_imap_connections WHERE account_hash = ?`).get(accountHash) as RawRow | undefined;
      return raw === undefined ? undefined : rowOf(raw);
    },
    count: () => Number((db.prepare('SELECT COUNT(*) AS n FROM mail_imap_connections').get() as { n: number }).n),
    insert: (r) => {
      db.prepare(
        `INSERT INTO mail_imap_connections(id, account_hash, host, port, security, username, username_hint, allow_self_signed, folder, uidvalidity, last_uid, linked_at, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(r.id, r.accountHash, r.host, r.port, r.security, r.username, r.usernameHint, r.allowSelfSigned ? 1 : 0, r.folder, r.uidValidity, r.lastUid, r.at, r.at);
    },
    update: (id, patch, at) => {
      const sets: string[] = ['updated_at = ?'];
      const params: Array<string | number | null> = [at];
      for (const [key, value] of Object.entries(patch)) {
        const column = COLUMN_OF[key as keyof ImapPatch];
        if (column === undefined) continue;
        sets.push(`${column} = ?`);
        params.push(BOOLEANS.has(key) ? (value === true ? 1 : 0) : key === 'lastCounts' ? (value === null ? null : JSON.stringify(value)) : (value as string | number | null));
      }
      db.prepare(`UPDATE mail_imap_connections SET ${sets.join(', ')} WHERE id = ?`).run(...params, id);
    },
    delete: (id) => Number(db.prepare('DELETE FROM mail_imap_connections WHERE id = ?').run(id).changes) > 0,
  };
}
