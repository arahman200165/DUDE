import type { Migration } from '@dude-devtools/sqlite-store';

/**
 * SaveSphere content store schema v18 (32-SS3, Milestone 898, PD-182, PD-183): the data the inbox backend and the replica wire need that older rows lack. No table changes shape.
 *
 * - `bookmark` feed rows. From this milestone every change of a `bookmarks` row writes a `bookmark` row in `change_feed` (the id is the item's, the revision the item's), which is how a desktop
 *   or Android replica learns the URL fields. A bookmark created at Milestones 895 to 897 has none, so a replica that syncs from the start would hold a bookmark item without its URL. This
 *   writes one upsert row per existing bookmark of a LIVE or trashed item, at the time of its last fetch (or the item's last update), with no device. A migration normally writes no
 *   operation (0015's backfill did not); this one must, because the feed is the only way a replica learns anything.
 * - Deleted-edit items in the inbox. PD-183 says a deleted-edit item (PD-159: edited after it was deleted elsewhere, so it stays in the trash flagged) waits in the inbox with reason
 *   `needs-review`; 0015 backfilled only live flagged items. A trashed item with `deleted_edit` set and no inbox entry gets one at its `updated_at`, like the live ones. No feed row, for the
 *   same reason as 0015: a replica learns the value from the item's next update.
 * - `idx_items_inbox_all`: the inbox list covers the live items AND those trashed deleted-edit items, which the 0015 partial index (live only) cannot serve, so this one has no trash condition.
 *
 * Never edit once shipped.
 */
export const saveSphereMigration0018: Migration = {
  version: 18,
  name: 'inbox-replica',
  minReaderVersion: 18,
  sql: `
INSERT INTO change_feed(entity_kind, entity_id, op, revision, at, device_id)
  SELECT 'bookmark', b.item_id, 'upsert', i.revision, COALESCE(b.fetched_at, i.updated_at), NULL
  FROM bookmarks b JOIN items i ON i.id = b.item_id ORDER BY i.rowid;
UPDATE items SET inbox_at = updated_at, inbox_reason = 'needs-review'
  WHERE deleted_edit = 1 AND trashed_at IS NOT NULL AND needs_review = 1 AND inbox_at IS NULL;
CREATE INDEX idx_items_inbox_all ON items(inbox_at DESC, id) WHERE inbox_at IS NOT NULL;
`,
};
