import type { Migration } from '@dude-devtools/sqlite-store';

/**
 * SaveSphere content store schema v25 (32-SS3, Milestone 918, PD-197 importers 3 and 5, PD-192, PD-193): the Microsoft Graph sources of the import framework (OneNote, and the Teams self-chat of a work or school
 * account). These runs have no upload: they are created from a linked Graph connection and fetch over the network, one bounded and throttled slice at a time, so everything a slice needs to resume lives here and
 * survives a Hub restart. Timestamps are ISO-8601 UTC TEXT; `*_at` instants of the throttle are epoch milliseconds. None of these tables is in the change feed, search, export or sync.
 *
 * `import_graph_runs`: one row per Graph run (cascades from `import_runs`). `connection_id` names the Graph connection (no foreign key: removing a connection fails the run `graph-connection-missing`, it does not
 * delete the run). `phase` is `listing` (reading the structure), `listed` (the owner's preview of counts), `fetching` (page content, throttled) and `fetched` (handed to the ordinary parse and commit).
 * `paused` is a closed reason a fetch waits for the owner (a revoked grant, a refused consent); `next_attempt_at` (epoch ms) is the earliest the next slice may run (backoff or throttle), `backoff_step` the
 * consecutive transient failures, `slice` the counter that makes each queued slice job unique. `chat_id` and `fetch_cursor` belong to Teams (the self-chat id and the next link of the newest-first walk).
 * `requests` counts the requests this run made.
 *
 * `import_graph_items`: the work list of a run. `kind` is a container (`notebook`, `group`, `section`) whose children are listed, a `page`, or a Teams `message`. `state` is `todo`, `done`, `failed` or `skipped`
 * (a page unchanged since the last import: its version matched `import_graph_versions`). `cursor` is a container's next link while its children are still being listed; `payload` holds what was fetched for a page
 * (the blob hashes of its HTML and resources, as JSON) or a message (its content); it is cleared when the run's snapshot is built. Page and message CONTENT is therefore here and in blobs held by an
 * `import-graph-raw` blob reference of the run: SCRUBBED from backups, dropped when the run ends.
 *
 * `import_graph_requests`: the throttle ledger of a connection: the instants of its recent requests to Graph (the limit is per app and user, so it is shared by every run of the connection). Rows older than an
 * hour are pruned. SCRUBBED from backups.
 *
 * `import_graph_versions`: the idempotency memory of the Graph sources: the `lastModifiedDateTime` a page had when an import of it was committed, so a re-run does not fetch a page that has not changed. Written only
 * when a commit handled the page (created, new version or unchanged), so a cancelled run never makes a later run skip a page. Cascades from nothing (it is keyed like `import_sources`; a purged item's page is
 * fetched again because `import_sources` has no row for it). Kept in backups, like `import_sources`. Never edit once shipped.
 */
export const saveSphereMigration0025: Migration = {
  version: 25,
  name: 'import-graph',
  minReaderVersion: 25,
  sql: `
CREATE TABLE import_graph_runs (
  run_id TEXT PRIMARY KEY REFERENCES import_runs(id) ON DELETE CASCADE,
  connection_id TEXT NOT NULL CHECK (length(connection_id) BETWEEN 1 AND 64),
  account_kind TEXT NOT NULL CHECK (account_kind IN ('personal', 'work')),
  kind TEXT NOT NULL CHECK (kind IN ('onenote', 'teams')),
  include_ink INTEGER NOT NULL DEFAULT 0 CHECK (include_ink IN (0, 1)),
  phase TEXT NOT NULL CHECK (phase IN ('listing', 'listed', 'fetching', 'fetched')),
  paused TEXT CHECK (paused IS NULL OR paused IN ('reauthorize-needed', 'admin-consent-required', 'client-rejected', 'secret-unreadable', 'unavailable')),
  chat_id TEXT CHECK (chat_id IS NULL OR length(chat_id) <= 256),
  fetch_cursor TEXT CHECK (fetch_cursor IS NULL OR length(fetch_cursor) <= 8192),
  next_attempt_at INTEGER NOT NULL DEFAULT 0 CHECK (next_attempt_at >= 0),
  backoff_step INTEGER NOT NULL DEFAULT 0 CHECK (backoff_step >= 0),
  slice INTEGER NOT NULL DEFAULT 0 CHECK (slice >= 0),
  requests INTEGER NOT NULL DEFAULT 0 CHECK (requests >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT, WITHOUT ROWID;

CREATE TABLE import_graph_items (
  run_id TEXT NOT NULL REFERENCES import_runs(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  kind TEXT NOT NULL CHECK (kind IN ('notebook', 'group', 'section', 'page', 'message')),
  remote_id TEXT NOT NULL CHECK (length(remote_id) BETWEEN 1 AND 512),
  title TEXT NOT NULL DEFAULT '',
  path_json TEXT NOT NULL DEFAULT '[]',
  version TEXT CHECK (version IS NULL OR length(version) <= 40),
  state TEXT NOT NULL DEFAULT 'todo' CHECK (state IN ('todo', 'done', 'failed', 'skipped')),
  cursor TEXT CHECK (cursor IS NULL OR length(cursor) <= 8192),
  detail TEXT CHECK (detail IS NULL OR length(detail) <= 40),
  payload TEXT,
  PRIMARY KEY (run_id, ordinal),
  UNIQUE (run_id, kind, remote_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX idx_import_graph_items_state ON import_graph_items(run_id, kind, state, ordinal);

CREATE TABLE import_graph_requests (
  connection_id TEXT NOT NULL CHECK (length(connection_id) BETWEEN 1 AND 64),
  at INTEGER NOT NULL CHECK (at >= 0)
) STRICT;
CREATE INDEX idx_import_graph_requests ON import_graph_requests(connection_id, at);

CREATE TABLE import_graph_versions (
  source_kind TEXT NOT NULL CHECK (length(source_kind) BETWEEN 2 AND 40),
  source_id TEXT NOT NULL CHECK (length(source_id) BETWEEN 1 AND 512),
  version TEXT NOT NULL CHECK (length(version) BETWEEN 1 AND 40),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (source_kind, source_id)
) STRICT, WITHOUT ROWID;
`,
};
