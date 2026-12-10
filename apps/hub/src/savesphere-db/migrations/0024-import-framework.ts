import type { Migration } from '@dude-devtools/sqlite-store';

/**
 * SaveSphere content store schema v24 (32-SS3, Milestone 912, PD-197, PD-199, PD-204): the import framework. Timestamps are ISO-8601 UTC TEXT written by the Hub. These tables are
 * deliberately in neither the change feed nor the full-text index and no export reads them: staging is not searchable, not synced, not exported and not sent to AI (PD-197), and nothing in it
 * is a library item until a commit writes one through the ordinary services.
 *
 * `import_runs`: one row per run. `state` is `staged` (the archive is uploaded, the parse job has not started), `parsing`, `previewed` (staged items wait for the owner), `committing`, then
 * `committed`, `cancelled` or `failed` (final). `archive_sha256` is the blob of the original archive, kept with an `import-archive` blob reference while the row lives; `collection_id` is the
 * "Import: <source> <date>" collection a commit made, `report_item_id` the note that carries the report (the one inbox entry, reason `import-report`). `commit_cursor` is the ordinal of the last
 * staged item a commit finished (-1: none), which makes a commit resumable. The counters are the preview and report numbers; `warnings_json` is the summary `[{code, count, sourceIds}]` and
 * `report_json` the closed report written when a commit ends. `error` is a closed code, never a message, a name or a path. Kept in backups: the run history and the report are the owner's record
 * and the archive blob reference travels with it.
 *
 * `import_staged_items`: the parsed items of a run, in archive order (`ordinal`). `body_text` is the Markdown or plain text (the PD-204 size rule decides at commit whether it becomes a note or a
 * file), the JSON columns hold the small lists, `content_hash` is the idempotency hash and `state` is what the commit did with the row (`pending`, `created`, `versioned`, `unchanged`, `skipped`,
 * `failed`; `detail` is a closed code: the PD-204 reason for an item stored as a file, or why it was skipped or failed). Staged attachment bytes are blobs held by an `import-staged` blob reference of the run. SCRUBBED from backups: staging is transient and a restored Hub starts no commit from it (a run that
 * lost its staging fails `staging-lost`).
 *
 * `import_sources`: the idempotency memory, one row per (source kind, source id) the framework ever imported, naming the item and the hash of the content that was imported. A re-run skips an item whose
 * hash is unchanged and makes a new version of one whose hash differs. It cascades from `items` (a purged item is forgotten, so the next run creates it again). Kept in backups, like `capture_versions`.
 * Never edit once shipped.
 */
export const saveSphereMigration0024: Migration = {
  version: 24,
  name: 'import-framework',
  minReaderVersion: 24,
  sql: `
CREATE TABLE import_runs (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 64),
  source_kind TEXT NOT NULL CHECK (length(source_kind) BETWEEN 2 AND 40),
  state TEXT NOT NULL CHECK (state IN ('staged', 'parsing', 'previewed', 'committing', 'committed', 'cancelled', 'failed')),
  file_name TEXT CHECK (file_name IS NULL OR length(file_name) <= 255),
  archive_sha256 TEXT CHECK (archive_sha256 IS NULL OR length(archive_sha256) = 64),
  archive_size INTEGER NOT NULL DEFAULT 0 CHECK (archive_size >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT,
  collection_id TEXT REFERENCES collections(id) ON DELETE SET NULL,
  report_item_id TEXT REFERENCES items(id) ON DELETE SET NULL,
  staged_items INTEGER NOT NULL DEFAULT 0 CHECK (staged_items >= 0),
  staged_attachments INTEGER NOT NULL DEFAULT 0 CHECK (staged_attachments >= 0),
  staged_bytes INTEGER NOT NULL DEFAULT 0 CHECK (staged_bytes >= 0),
  commit_cursor INTEGER NOT NULL DEFAULT -1 CHECK (commit_cursor >= -1),
  created_items INTEGER NOT NULL DEFAULT 0 CHECK (created_items >= 0),
  versioned_items INTEGER NOT NULL DEFAULT 0 CHECK (versioned_items >= 0),
  unchanged_items INTEGER NOT NULL DEFAULT 0 CHECK (unchanged_items >= 0),
  skipped_items INTEGER NOT NULL DEFAULT 0 CHECK (skipped_items >= 0),
  failed_items INTEGER NOT NULL DEFAULT 0 CHECK (failed_items >= 0),
  too_large_items INTEGER NOT NULL DEFAULT 0 CHECK (too_large_items >= 0),
  warnings_json TEXT NOT NULL DEFAULT '[]',
  report_json TEXT,
  preview_digest TEXT CHECK (preview_digest IS NULL OR length(preview_digest) = 64),
  error TEXT CHECK (error IS NULL OR length(error) <= 64)
) STRICT, WITHOUT ROWID;
CREATE INDEX idx_import_runs_created ON import_runs(created_at DESC, id);
CREATE INDEX idx_import_runs_state ON import_runs(state, updated_at);

CREATE TABLE import_staged_items (
  run_id TEXT NOT NULL REFERENCES import_runs(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  source_id TEXT NOT NULL CHECK (length(source_id) BETWEEN 1 AND 512),
  item_type TEXT NOT NULL CHECK (item_type IN ('note', 'bookmark', 'file')),
  title TEXT NOT NULL,
  body_format TEXT CHECK (body_format IS NULL OR body_format IN ('markdown', 'plain')),
  body_text TEXT,
  body_bytes INTEGER NOT NULL DEFAULT 0 CHECK (body_bytes >= 0),
  url TEXT,
  tags_json TEXT NOT NULL DEFAULT '[]',
  collection_path_json TEXT NOT NULL DEFAULT '[]',
  source_meta_json TEXT,
  attachments_json TEXT NOT NULL DEFAULT '[]',
  content_hash TEXT NOT NULL CHECK (length(content_hash) = 64),
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'created', 'versioned', 'unchanged', 'skipped', 'failed')),
  item_id TEXT,
  detail TEXT CHECK (detail IS NULL OR length(detail) <= 40),
  PRIMARY KEY (run_id, ordinal),
  UNIQUE (run_id, source_id)
) STRICT;
CREATE INDEX idx_import_staged_state ON import_staged_items(run_id, state, ordinal);

CREATE TABLE import_sources (
  source_kind TEXT NOT NULL CHECK (length(source_kind) BETWEEN 2 AND 40),
  source_id TEXT NOT NULL CHECK (length(source_id) BETWEEN 1 AND 512),
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  content_hash TEXT NOT NULL CHECK (length(content_hash) = 64),
  run_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (source_kind, source_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX idx_import_sources_item ON import_sources(item_id);
`,
};
