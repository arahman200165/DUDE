import type { Migration } from '@dude-devtools/sqlite-store';

/**
 * SaveSphere content store schema v22 (32-SS3, Milestone 909, PD-192): the IMAP connector's connection records. Timestamps are ISO-8601 UTC TEXT written by the Hub. The table is kept content
 * (`SAVESPHERE_KEPT_TABLES`) and is in neither the change feed nor the full-text index. THE PASSWORD IS NOT HERE: it lives only in the machine-bound secret store (purpose `savesphere.mail.imap`), which
 * a backup never carries, so a restored Hub keeps the connection, finds its password missing at the next poll and says `auth-failed` until the owner enters it again.
 *
 * `mail_imap_connections`: one row per mailbox. `account_hash` is the SHA-256 of the provider, the host, the port and the lower-cased user name, so the same account entered twice is one connection (a
 * re-link). `username` is what the Hub logs in with (an IMAP login needs it; it is not a secret and is never shown: `username_hint` is it with all but the first character masked); `host` and `port` are the
 * owner's own entries. `security` is `tls` (implicit) or `starttls`: there is no plain-text mode.
 * `allow_self_signed` is the owner's per-connection acceptance of a certificate that does not verify (default off). `folder` is the ONE watched folder; `uidvalidity` and `last_uid` are the position: every UID
 * of that UIDVALIDITY up to `last_uid` has been captured or deliberately skipped (it advances only after a message is handled, so a poll after a crash or an offline Hub resumes from it). `walk` is the
 * mode of the walk in progress (`initial`, `incremental`, or `resync` after the server changed the UIDVALIDITY) and goes back to `incremental` when a walk reaches the end of the folder. `state`, `last_error`
 * and `failures` drive the poll job and the view; `next_poll_at` is the earliest next poll; `last_counts_json` is the last run's counters. Never edit once shipped.
 */
export const saveSphereMigration0022: Migration = {
  version: 22,
  name: 'mail-imap',
  minReaderVersion: 22,
  sql: `
CREATE TABLE mail_imap_connections (
  id TEXT PRIMARY KEY,
  account_hash TEXT NOT NULL UNIQUE CHECK (length(account_hash) = 64),
  host TEXT NOT NULL CHECK (length(host) BETWEEN 1 AND 253),
  port INTEGER NOT NULL CHECK (port BETWEEN 1 AND 65535),
  security TEXT NOT NULL CHECK (security IN ('tls', 'starttls')),
  username TEXT NOT NULL CHECK (length(username) BETWEEN 1 AND 256),
  username_hint TEXT NOT NULL CHECK (length(username_hint) BETWEEN 1 AND 320),
  allow_self_signed INTEGER NOT NULL DEFAULT 0 CHECK (allow_self_signed IN (0, 1)),
  folder TEXT NOT NULL CHECK (length(folder) BETWEEN 1 AND 512),
  uidvalidity INTEGER CHECK (uidvalidity IS NULL OR uidvalidity BETWEEN 0 AND 4294967295),
  last_uid INTEGER NOT NULL DEFAULT 0 CHECK (last_uid BETWEEN 0 AND 4294967295),
  walk TEXT NOT NULL DEFAULT 'initial' CHECK (walk IN ('initial', 'incremental', 'resync')),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  state TEXT NOT NULL DEFAULT 'never-polled' CHECK (state IN ('never-polled', 'ok', 'partial', 'backoff', 'error')),
  last_error TEXT CHECK (last_error IS NULL OR last_error IN ('auth-failed', 'tls-failed', 'host-unreachable', 'folder-not-found', 'rate-limited', 'unavailable', 'secret-unreadable', 'internal')),
  failures INTEGER NOT NULL DEFAULT 0 CHECK (failures >= 0),
  next_poll_at TEXT,
  last_poll_at TEXT,
  last_ok_at TEXT,
  last_counts_json TEXT CHECK (last_counts_json IS NULL OR length(last_counts_json) <= 512),
  linked_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT, WITHOUT ROWID;
`,
};
