import type { Migration } from '@dude-devtools/sqlite-store';

/**
 * SaveSphere content store schema v20 (32-SS3, Milestone 907, PD-192): the mail connectors' connection records, so far Gmail's. Timestamps are ISO-8601 UTC TEXT written by the Hub. Both tables are kept
 * content (`SAVESPHERE_KEPT_TABLES`) and neither is in the change feed or the full-text index. NO secret is here: the refresh token lives only in the machine-bound secret store (purpose
 * `savesphere.mail.google`), which a backup never carries, so a restored Hub keeps the connection, finds its token missing at the next poll and says `reauthorize-needed`.
 *
 * `mail_connections`: one row per linked account of a provider (`provider` is a closed word, `gmail` today; Microsoft Graph and IMAP join in the same table). `account_hash` is the SHA-256 of the
 * lower-cased address (the Hub never keeps the address itself; `account_hint` is it with the local part masked, for the owner's screen). `label_name` is the watched label and `label_id` its resolved
 * Gmail id (null until resolved or after the name changes); `history_id` is the Gmail history position a poll resumes from (null: the first run captures what carries the label now) and
 * `sync_cursor` the position of a first run or a re-sync that stopped at its per-run cap (a small JSON object, no content). `state`, `last_error` and `failures` drive the poll job and the connection
 * view; `next_poll_at` is the earliest next poll (a backoff pushes it out); `last_counts_json` is the last run's four counters. Never edit once shipped.
 *
 * `mail_gmail_threads`: the Gmail threads of a connection whose messages have been captured, so a later reply (which Gmail does not label) joins the note. It is bounded by the connector (the oldest
 * rows are pruned) and cascades from the connection.
 */
export const saveSphereMigration0020: Migration = {
  version: 20,
  name: 'mail-connections',
  minReaderVersion: 20,
  sql: `
CREATE TABLE mail_connections (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('gmail')),
  account_hash TEXT NOT NULL CHECK (length(account_hash) = 64),
  account_hint TEXT NOT NULL CHECK (length(account_hint) BETWEEN 1 AND 320),
  label_name TEXT NOT NULL CHECK (length(label_name) BETWEEN 1 AND 225),
  label_id TEXT CHECK (label_id IS NULL OR length(label_id) BETWEEN 1 AND 128),
  history_id TEXT CHECK (history_id IS NULL OR length(history_id) BETWEEN 1 AND 32),
  sync_cursor TEXT CHECK (sync_cursor IS NULL OR length(sync_cursor) <= 2048),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  state TEXT NOT NULL DEFAULT 'never-polled' CHECK (state IN ('never-polled', 'ok', 'partial', 'backoff', 'error')),
  last_error TEXT CHECK (last_error IS NULL OR last_error IN ('reauthorize-needed', 'label-not-found', 'label-is-system', 'api-disabled', 'client-missing', 'secret-unreadable', 'rate-limited', 'unavailable', 'internal')),
  failures INTEGER NOT NULL DEFAULT 0 CHECK (failures >= 0),
  next_poll_at TEXT,
  last_poll_at TEXT,
  last_ok_at TEXT,
  last_counts_json TEXT CHECK (last_counts_json IS NULL OR length(last_counts_json) <= 512),
  linked_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (provider, account_hash)
) STRICT, WITHOUT ROWID;
CREATE TABLE mail_gmail_threads (
  connection_id TEXT NOT NULL REFERENCES mail_connections(id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL CHECK (length(thread_id) BETWEEN 1 AND 64),
  seen_at TEXT NOT NULL,
  PRIMARY KEY (connection_id, thread_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX idx_mail_gmail_threads_seen ON mail_gmail_threads(connection_id, seen_at);
`,
};
