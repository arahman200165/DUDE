import type { Migration } from '@dude-devtools/sqlite-store';

/**
 * SaveSphere content store schema v7 (32-SS2, Milestone 864, PD-158, PD-159, PD-171): the metadata sync tables. SaveSphere keeps its own
 * feed (it is not the `dude-devtools.db` `change_feed`/`ENTITY_CODECS`), with every rule of the Sync Protocol Minimum Acceptance Contract on its
 * own tables: a total order, idempotent operations, tombstones and per-replica cursors. Timestamps are ISO-8601 UTC TEXT.
 *
 * `change_feed`: one row per committed metadata change, written in the same transaction as the change; `seq` is the global monotonic
 * order (AUTOINCREMENT, so a number is never reused after a compaction). `entity_kind` is the writer's closed vocabulary
 * (`item`, `collection`, `member`, `tag`, `item-tag` and so on) and `entity_id` its key (a composite pair for a set element); it is
 * not a CHECK because SQLite cannot widen one without rebuilding a table that grows without bound. `op` is `upsert` or `delete`.
 * Vault items (PD-176) never write a row here. Document updates are numbered per document by a later migration and are not in this feed.
 *
 * `applied_ops`: `(device_id, op_id)` is the idempotency key of a pushed operation; `applied_seq` is the feed row the first application
 * produced, or NULL when it changed nothing, so a replay answers the same result. `tombstones` keeps `(entity_kind, entity_id)` of a
 * deleted entity with its final revision until compaction, so a replica that was offline learns of the deletion. All three are kept
 * content: a restored Hub keeps its order, its idempotency memory and its deletions.
 *
 * `replicas`: one row per device that enabled the SaveSphere category (PD-171). It is per-device state of THIS Hub
 * (`SAVESPHERE_SCRUBBED_TABLES`, like `device_sync_state` is cleared on restore, because every desktop re-pairs and the owner confirms
 * the first-sync preview and budget again): `confirmed_at` is set when the owner confirmed that preview and budget prompt, `last_seq` is
 * the feed cursor the Hub last served, `budget_bytes` the owner-adjustable device budget (PD-174) and `used_bytes` the last size the replica
 * reported. `device_id` is a plain TEXT (no reference to `dude-devtools.db`). Never edit once shipped.
 */
export const saveSphereMigration0007: Migration = {
  version: 7,
  name: 'notes-sync',
  minReaderVersion: 7,
  sql: `
CREATE TABLE change_feed (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_kind TEXT NOT NULL CHECK (length(entity_kind) BETWEEN 1 AND 32),
  entity_id TEXT NOT NULL,
  op TEXT NOT NULL CHECK (op IN ('upsert', 'delete')),
  revision INTEGER NOT NULL CHECK (revision >= 0),
  at TEXT NOT NULL,
  device_id TEXT
) STRICT;
CREATE INDEX idx_change_feed_entity ON change_feed(entity_kind, entity_id, seq);
CREATE TABLE applied_ops (
  device_id TEXT NOT NULL,
  op_id TEXT NOT NULL,
  applied_seq INTEGER,
  applied_at TEXT NOT NULL,
  PRIMARY KEY (device_id, op_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX idx_applied_ops_applied_at ON applied_ops(applied_at);
CREATE TABLE tombstones (
  entity_kind TEXT NOT NULL CHECK (length(entity_kind) BETWEEN 1 AND 32),
  entity_id TEXT NOT NULL,
  deleted_at TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 0),
  PRIMARY KEY (entity_kind, entity_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX idx_tombstones_deleted_at ON tombstones(deleted_at);
CREATE TABLE replicas (
  device_id TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  confirmed_at TEXT,
  last_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
  budget_bytes INTEGER NOT NULL CHECK (budget_bytes >= 0),
  used_bytes INTEGER NOT NULL DEFAULT 0 CHECK (used_bytes >= 0),
  last_synced_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
`,
};
