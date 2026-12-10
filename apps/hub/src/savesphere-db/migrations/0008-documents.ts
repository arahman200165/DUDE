import type { Migration } from '@dude-devtools/sqlite-store';

/**
 * SaveSphere content store schema v8 (32-SS2, Milestone 866, PD-158, PD-161, PD-162, PD-165, PD-166): the document store. A rich note body is
 * a Yjs document (`@dude-devtools/savesphere-doc`) that the Hub numbers, merges and materializes; every table here is kept content
 * (`SAVESPHERE_KEPT_TABLES`) and cascades from `items`, so purging an item removes its body, its history and its passages. Timestamps are
 * ISO-8601 UTC TEXT. Document bytes are opaque `BLOB`s to SQL; only the Hub decodes them.
 *
 * `doc_state`: one row per item that has a body: the merged Yjs state (`Y.encodeStateAsUpdate`, at most 4 MiB, PD-161), its byte count, and
 * `last_seq`, the number of the newest update folded into it (a replica that rebases receives this state with this number). `last_edit_at`
 * and `snapshotted_seq` feed the idle-snapshot clock (PD-166): the document is dirty while `last_seq > snapshotted_seq`. `materialized_seq`
 * is the newest update the passages and derived links reflect, so a crash between an update and its debounced materialization is caught up
 * on the next start instead of leaving `doc_blocks` stale.
 *
 * `doc_updates`: the per-document update log, numbered `1, 2, 3...` by the Hub (replicas pull `afterSeq` and need no state vectors). `origin`
 * is `client` for an update a writer pushed and `hub-repair` for the deterministic block-ID repair the Hub authored itself (`device_id` is
 * NULL then); the restore of a later milestone writes `restore`. The log is not compacted here: a snapshot (below) is what lets a replica
 * rebase past it.
 *
 * `doc_snapshots`: full states for history (PD-165, PD-166). `kind` is `idle` (thinned by `savesphere.history-thin`), `pre-restore` (written
 * before a restore, so it is undoable), `named` (owner-pinned) or `restore-base` (the state a restore forked from); only `idle` thins.
 * `seq` is the update number the state covers. `idx_doc_snapshots_item` serves the history list and the idle clock, `idx_doc_snapshots_kind`
 * the thinning sweep.
 *
 * `doc_blocks`: the materialized passages, one row per non-empty text block in document order (`ordinal` from 0). `kind` is the passage field
 * kind of `@dude-devtools/savesphere-doc`, `hash` a content hash of `text` so a later search index rebuild can skip unchanged passages. The primary key is
 * `(item_id, ordinal)`, not the block ID: concurrent splits can briefly duplicate a block ID between repairs, and the materializer must still
 * write every passage. It is an ordinary rowid table so the FTS5 table of Milestone 869 can use it as external content.
 * Never edit once shipped.
 */
export const saveSphereMigration0008: Migration = {
  version: 8,
  name: 'documents',
  minReaderVersion: 8,
  sql: `
CREATE TABLE doc_state (
  item_id TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
  state BLOB NOT NULL,
  state_bytes INTEGER NOT NULL CHECK (state_bytes >= 0),
  last_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
  last_edit_at TEXT,
  snapshotted_seq INTEGER NOT NULL DEFAULT 0 CHECK (snapshotted_seq >= 0),
  materialized_seq INTEGER NOT NULL DEFAULT 0 CHECK (materialized_seq >= 0),
  updated_at TEXT NOT NULL
) STRICT;
CREATE INDEX idx_doc_state_unmaterialized ON doc_state(item_id) WHERE materialized_seq < last_seq;
CREATE INDEX idx_doc_state_dirty ON doc_state(last_edit_at) WHERE snapshotted_seq < last_seq;
CREATE TABLE doc_updates (
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  update_bytes BLOB NOT NULL,
  bytes INTEGER NOT NULL CHECK (bytes >= 0),
  origin TEXT NOT NULL DEFAULT 'client' CHECK (origin IN ('client', 'hub-repair', 'restore')),
  device_id TEXT,
  at TEXT NOT NULL,
  PRIMARY KEY (item_id, seq)
) STRICT;
CREATE TABLE doc_snapshots (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK (seq >= 0),
  state BLOB NOT NULL,
  bytes INTEGER NOT NULL CHECK (bytes >= 0),
  kind TEXT NOT NULL CHECK (kind IN ('idle', 'pre-restore', 'named', 'restore-base')),
  label TEXT CHECK (label IS NULL OR length(label) BETWEEN 1 AND 120),
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX idx_doc_snapshots_item ON doc_snapshots(item_id, created_at DESC, id);
CREATE INDEX idx_doc_snapshots_kind ON doc_snapshots(kind, created_at);
CREATE TABLE doc_blocks (
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  block_id TEXT NOT NULL CHECK (length(block_id) BETWEEN 1 AND 64),
  kind TEXT NOT NULL CHECK (length(kind) BETWEEN 1 AND 32),
  text TEXT NOT NULL,
  hash TEXT NOT NULL,
  PRIMARY KEY (item_id, ordinal)
) STRICT;
CREATE INDEX idx_doc_blocks_block ON doc_blocks(item_id, block_id);
`,
};
