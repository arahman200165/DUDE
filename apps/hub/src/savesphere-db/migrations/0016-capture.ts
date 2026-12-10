import type { Migration } from '@dude-devtools/sqlite-store';

/**
 * SaveSphere content store schema v16 (32-SS3, Milestone 893, PD-182, PD-184, PD-185, PD-190): the capture tables. Timestamps are ISO-8601 UTC TEXT and ids UUIDv7 TEXT written
 * by the Hub, like every table since 0006. All four are kept content (`SAVESPHERE_KEPT_TABLES`): a restored Hub keeps its idempotency memory, its capture history, its
 * bookmarks and its derived data. None is in the change feed yet (the replica carries bookmark fields from Milestone 898).
 *
 * `capture_receipts` (PD-184): the idempotency memory of the capture routes. The PRIMARY KEY is the envelope's idempotency key (a UUIDv7 from a client, or the SHA-256 hex of
 * `channel:sourceId` from a server-side channel), so `INSERT ... ON CONFLICT DO NOTHING` and a read of the row decide "first post or replay" in one transaction with the item
 * insert. A replay returns `{ itemId, key, channel, outcome, duplicate: true }` built from the row. `outcome` is `created` (this key made the item) or `seen-again` (the key
 * was new but its dedupe key matched an existing item, so only a `capture_events` row was added, PD-185). `item_id` is deliberately NOT a foreign key: a receipt outlives a
 * purged item, so a delayed retry of a captured-then-purged item answers from its receipt rather than resurrecting the item. `channel` is a length check, not a CHECK on the
 * closed set (`CAPTURE_CHANNELS` in `@dude-devtools/savesphere`), because SQLite cannot widen a CHECK without a rebuild and a new channel must not need one; the service validates it. A prune
 * job (later) deletes old receipts by `created_at`.
 *
 * `capture_events` (PD-185): one row per capture that touched an item, so "seen again" is visible and the original keeps its provenance. `kind` is `captured` (the capture that
 * created the item) or `seen-again` (a different key with the same dedupe key; the original also goes back to the inbox with reason `duplicate`). `key` is the capture's
 * idempotency key (UNIQUE, so a replay can never log twice); there is no foreign key to `capture_receipts`, so pruning receipts keeps the history. `source` is the envelope's
 * source (account, source URL or source id) as text, `device_id` the capturing device, `client_at` the envelope's client time and `at` the Hub's time. They are content, never
 * audited. The rows cascade from `items`.
 *
 * `bookmarks` (PD-182): the URL fields of a `bookmark` item, one row per item (`item_id` is the primary key and cascades). `url` is what was captured; `normalized_url` is the PD-185
 * dedupe key, indexed but NOT unique: a trashed bookmark, a conflict copy and an import-as-copies legitimately repeat it, and the service decides whether a duplicate is created.
 * `final_url` is the URL after redirects. `icon_sha256` and `image_sha256` reference the blob catalogue without a cascade (like `attachments`): the fetch job adds a `blob_refs`
 * reference (owner kind `bookmark`) in the same transaction and a purge releases it before the item's cascade. `fetch_state` is `pending`, `done`, `failed`, `blocked` (the SSRF guard
 * refused) or `skipped`; `fetch_error` is one closed code (never a message or a URL) and `archive_state` is `none`, `pending`, `done`, `failed` or `refused` (PD-191). The two partial
 * indexes find unfinished work, which a restored Hub must re-derive because `jobs` is scrubbed.
 *
 * `derived_artifacts` (PD-190, PD-198): the base of the processing pipeline. One row is the output of one processor on one source: `source_sha256` is the SHA-256 of the input bytes
 * (a blob, or the fetched page), `processor` and `processor_version` name the code that ran (for example `readable-text` and `1`), `params_hash` is the hash of its parameters
 * (so a change of settings is visible; it is not part of the identity) and `kind` the closed-by-the-writer family of the result. The row is idempotent on (item, source, processor,
 * version): a rerun of the same processor on the same bytes does nothing. The identity includes the item because two items can share a blob (SHA-256 dedupe) and each must keep its
 * own artifact, which a purge of one must not remove from the other; a literal reading of PD-190 ("source, processor and version") would let the second item find none. The result is
 * a text or JSON blob (`output_sha256`, size) referenced from `blob_refs` with owner kind `derived-artifact`; a failed run records `state = 'failed'` with a closed `error` code so
 * it is not retried until the version changes. Its passages enter the full-text index in the milestone that builds the processor (905). Rows cascade from `items`.
 * Never edit once shipped.
 */
export const saveSphereMigration0016: Migration = {
  version: 16,
  name: 'capture',
  minReaderVersion: 16,
  sql: `
CREATE TABLE capture_receipts (
  key TEXT PRIMARY KEY CHECK (length(key) BETWEEN 8 AND 128),
  item_id TEXT NOT NULL CHECK (length(item_id) BETWEEN 1 AND 64),
  channel TEXT NOT NULL CHECK (length(channel) BETWEEN 1 AND 32),
  outcome TEXT NOT NULL CHECK (outcome IN ('created', 'seen-again')),
  created_at TEXT NOT NULL
) STRICT, WITHOUT ROWID;
CREATE INDEX idx_capture_receipts_created ON capture_receipts(created_at);
CREATE INDEX idx_capture_receipts_item ON capture_receipts(item_id);
CREATE TABLE capture_events (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  key TEXT NOT NULL CHECK (length(key) BETWEEN 8 AND 128),
  kind TEXT NOT NULL CHECK (kind IN ('captured', 'seen-again')),
  channel TEXT NOT NULL CHECK (length(channel) BETWEEN 1 AND 32),
  source TEXT CHECK (source IS NULL OR length(source) <= 2048),
  device_id TEXT CHECK (device_id IS NULL OR length(device_id) <= 64),
  client_at TEXT,
  at TEXT NOT NULL
) STRICT;
CREATE UNIQUE INDEX idx_capture_events_key ON capture_events(key);
CREATE INDEX idx_capture_events_item ON capture_events(item_id, at, id);
CREATE TABLE bookmarks (
  item_id TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
  url TEXT NOT NULL CHECK (length(url) BETWEEN 1 AND 8192),
  normalized_url TEXT NOT NULL CHECK (length(normalized_url) BETWEEN 1 AND 8192),
  final_url TEXT CHECK (final_url IS NULL OR length(final_url) <= 8192),
  site_name TEXT CHECK (site_name IS NULL OR length(site_name) <= 300),
  description TEXT CHECK (description IS NULL OR length(description) <= 4000),
  icon_sha256 TEXT REFERENCES blobs(sha256),
  image_sha256 TEXT REFERENCES blobs(sha256),
  fetch_state TEXT NOT NULL DEFAULT 'pending' CHECK (fetch_state IN ('pending', 'done', 'failed', 'blocked', 'skipped')),
  fetch_error TEXT CHECK (fetch_error IS NULL OR length(fetch_error) <= 64),
  fetched_at TEXT,
  archive_state TEXT NOT NULL DEFAULT 'none' CHECK (archive_state IN ('none', 'pending', 'done', 'failed', 'refused'))
) STRICT;
CREATE INDEX idx_bookmarks_normalized_url ON bookmarks(normalized_url);
CREATE INDEX idx_bookmarks_fetch_pending ON bookmarks(item_id) WHERE fetch_state = 'pending';
CREATE INDEX idx_bookmarks_archive_pending ON bookmarks(item_id) WHERE archive_state = 'pending';
CREATE INDEX idx_bookmarks_icon ON bookmarks(icon_sha256) WHERE icon_sha256 IS NOT NULL;
CREATE INDEX idx_bookmarks_image ON bookmarks(image_sha256) WHERE image_sha256 IS NOT NULL;
CREATE TABLE derived_artifacts (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (length(kind) BETWEEN 1 AND 32),
  source_sha256 TEXT NOT NULL CHECK (length(source_sha256) = 64 AND source_sha256 NOT GLOB '*[^0-9a-f]*'),
  processor TEXT NOT NULL CHECK (length(processor) BETWEEN 1 AND 64),
  processor_version TEXT NOT NULL CHECK (length(processor_version) BETWEEN 1 AND 32),
  params_hash TEXT NOT NULL DEFAULT '' CHECK (length(params_hash) <= 64),
  state TEXT NOT NULL DEFAULT 'ok' CHECK (state IN ('ok', 'failed')),
  error TEXT CHECK (error IS NULL OR length(error) <= 64),
  output_sha256 TEXT REFERENCES blobs(sha256),
  output_size INTEGER CHECK (output_size IS NULL OR output_size >= 0),
  created_at TEXT NOT NULL,
  CHECK (state = 'failed' OR error IS NULL),
  CHECK (state = 'ok' OR output_sha256 IS NULL)
) STRICT;
CREATE UNIQUE INDEX idx_derived_artifacts_identity ON derived_artifacts(item_id, source_sha256, processor, processor_version);
CREATE INDEX idx_derived_artifacts_source ON derived_artifacts(source_sha256, processor);
CREATE INDEX idx_derived_artifacts_output ON derived_artifacts(output_sha256) WHERE output_sha256 IS NOT NULL;
`,
};
