import type { Migration } from '@dude-devtools/sqlite-store';

/**
 * SaveSphere content store schema v21 (32-SS3, Milestone 908, PD-192): the Microsoft Graph connector's connection records. Timestamps are ISO-8601 UTC TEXT written by the Hub. The table is kept content
 * (`SAVESPHERE_KEPT_TABLES`) and is in neither the change feed nor the full-text index. NO secret is here: the refresh token lives only in the machine-bound secret store (purpose
 * `savesphere.mail.microsoft`), which a backup never carries, so a restored Hub keeps the connection, finds its token missing at the next poll and says `reauthorize-needed`.
 *
 * Why a table of its own, not `mail_connections` (migration 0020): that table's `provider` and `last_error` CHECKs are closed to Gmail's words and its `label_name` is NOT NULL, and a shipped migration is
 * never edited, so widening it would mean rebuilding a kept table (a copy, a drop and a rename, with the thread table's foreign key re-pointed) for columns Graph does not share. A Graph connection has no
 * label, no history id and no thread map; it has a client id and authority of its own, a tenant, a watched folder and/or category, a delta link and a Teams self-chat position.
 *
 * `mail_graph_connections`: one row per linked account. `account_hash` is the SHA-256 of the provider, the tenant id and the account's object id (the Hub never keeps the address; `account_hint` is it with the
 * local part masked, for the owner's screen). `client_id` and `authority` are the owner's own app registration; `account_kind` and `tenant_id` come from the id token after the link (the consumer tenant
 * `9188040d-6c67-4c5b-b112-36a304b66dad` is `personal`), and a personal account can never have `teams` on. `folder_id` (a Graph id or a well-known name such as `inbox`) and/or `category` is the watch (at least
 * one); `since_at` is the cutoff a first poll starts from when the owner chose not to take what is already there. `delta_link` is the stored delta position of the folder walk (null before the first complete
 * walk) and `sync_cursor` the next link of a walk that stopped at its per-run cap; `mail_hw` is the `lastModifiedDateTime` high-water mark of a category-only watch. `chat_scope` records that the consent
 * included `Chat.Read`; `teams`, `teams_chat_id` (the self-chat, found once), `teams_hw` (the `lastModifiedDateTime` high-water mark) and `teams_error` are the Teams self-chat's state, which never stops the mail
 * poll. `state`, `last_error` and `failures` drive the poll job and the view; `next_poll_at` is the earliest next poll; `last_counts_json` is the last run's counters. Never edit once shipped.
 */
export const saveSphereMigration0021: Migration = {
  version: 21,
  name: 'mail-graph',
  minReaderVersion: 21,
  sql: `
CREATE TABLE mail_graph_connections (
  id TEXT PRIMARY KEY,
  account_hash TEXT NOT NULL UNIQUE CHECK (length(account_hash) = 64),
  account_hint TEXT NOT NULL CHECK (length(account_hint) BETWEEN 1 AND 320),
  account_kind TEXT NOT NULL CHECK (account_kind IN ('personal', 'work')),
  tenant_id TEXT NOT NULL CHECK (length(tenant_id) BETWEEN 1 AND 64),
  authority TEXT NOT NULL CHECK (authority IN ('common', 'consumers', 'organizations')),
  client_id TEXT NOT NULL CHECK (length(client_id) BETWEEN 8 AND 64),
  employer_ack INTEGER NOT NULL DEFAULT 0 CHECK (employer_ack IN (0, 1)),
  folder_id TEXT CHECK (folder_id IS NULL OR length(folder_id) BETWEEN 1 AND 512),
  folder_name TEXT CHECK (folder_name IS NULL OR length(folder_name) BETWEEN 1 AND 256),
  category TEXT CHECK (category IS NULL OR length(category) BETWEEN 1 AND 255),
  since_at TEXT,
  delta_link TEXT CHECK (delta_link IS NULL OR length(delta_link) <= 8192),
  sync_cursor TEXT CHECK (sync_cursor IS NULL OR length(sync_cursor) <= 8192),
  mail_hw TEXT,
  chat_scope INTEGER NOT NULL DEFAULT 0 CHECK (chat_scope IN (0, 1)),
  teams INTEGER NOT NULL DEFAULT 0 CHECK (teams IN (0, 1)),
  teams_chat_id TEXT CHECK (teams_chat_id IS NULL OR length(teams_chat_id) BETWEEN 1 AND 256),
  teams_hw TEXT,
  teams_error TEXT CHECK (teams_error IS NULL OR teams_error IN ('teams-chat-not-found', 'teams-forbidden', 'teams-unavailable')),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  state TEXT NOT NULL DEFAULT 'never-polled' CHECK (state IN ('never-polled', 'ok', 'partial', 'backoff', 'error')),
  last_error TEXT CHECK (last_error IS NULL OR last_error IN ('reauthorize-needed', 'admin-consent-required', 'client-rejected', 'folder-not-found', 'category-not-found', 'secret-unreadable', 'rate-limited', 'unavailable', 'internal')),
  failures INTEGER NOT NULL DEFAULT 0 CHECK (failures >= 0),
  next_poll_at TEXT,
  last_poll_at TEXT,
  last_ok_at TEXT,
  last_counts_json TEXT CHECK (last_counts_json IS NULL OR length(last_counts_json) <= 512),
  linked_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (folder_id IS NOT NULL OR category IS NOT NULL),
  CHECK (teams = 0 OR (account_kind = 'work' AND chat_scope = 1))
) STRICT, WITHOUT ROWID;
`,
};
