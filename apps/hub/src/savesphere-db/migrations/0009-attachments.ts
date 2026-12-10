import type { Migration } from '@dude-devtools/sqlite-store';

/**
 * SaveSphere content store schema v9 (32-SS2, Milestone 868, PD-156, PD-158, PD-167, PD-174): attachments. Kept content
 * (`SAVESPHERE_KEPT_TABLES`): a restored Hub keeps which blob belongs to which item and under which name. The bytes are the SS1 blob store's;
 * `blob_refs` (migration 0002) carries one reference per attachment with owner kind `attachment` and the attachment id as owner id, added in the
 * transaction that creates the row, so garbage collection can tell a live blob from an orphan. A purge (Milestone 874) must release those
 * references with `removeOwnerBlobRefs` before it lets the item's `ON DELETE CASCADE` remove the rows, because `blob_refs` has no foreign key to here.
 *
 * `blob_sha256` references `blobs` without a cascade: the catalogue row must exist (it is created by the upload) and is never removed while a
 * reference lives. `name` and `media_type` are display data the writer normalizes (a name is never a path; a media type is `type/subtype` in
 * lower case with no parameters). `role` is `original` (the one file of a File item, enforced by a partial unique index; it cannot be trashed alone,
 * it leaves with its item) or `attachment` (a note's file). The type rule (an `original` only on a `file`, an `attachment` only on a `note`) needs the
 * item's type, which SQLite cannot check across tables without a trigger, so the service enforces it. An attachment is immutable: only `trashed_at`
 * and `revision` ever change (PD-167: trash and restore are soft; nothing is deleted except by the purge of Milestone 874). `revision` starts at 1 and
 * is the revision of the attachment's `change_feed` row. `item_id` cascades, so a purged item takes its rows.
 * Never edit once shipped.
 */
export const saveSphereMigration0009: Migration = {
  version: 9,
  name: 'attachments',
  minReaderVersion: 9,
  sql: `
CREATE TABLE attachments (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  blob_sha256 TEXT NOT NULL REFERENCES blobs(sha256),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 255),
  media_type TEXT NOT NULL CHECK (length(media_type) BETWEEN 3 AND 127),
  size INTEGER NOT NULL CHECK (size >= 0),
  role TEXT NOT NULL CHECK (role IN ('original', 'attachment')),
  trashed_at TEXT,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at TEXT NOT NULL,
  created_by_device TEXT,
  CHECK (role = 'attachment' OR trashed_at IS NULL)
) STRICT;
CREATE INDEX idx_attachments_item ON attachments(item_id, created_at, id);
CREATE UNIQUE INDEX idx_attachments_original ON attachments(item_id) WHERE role = 'original';
CREATE INDEX idx_attachments_blob ON attachments(blob_sha256, created_at, id);
CREATE INDEX idx_attachments_trashed ON attachments(trashed_at, id) WHERE trashed_at IS NOT NULL;
`,
};
