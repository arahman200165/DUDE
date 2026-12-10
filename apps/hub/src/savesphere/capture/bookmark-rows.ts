import type { SaveSphereBookmark, SaveSphereBookmarkArchiveState, SaveSphereBookmarkFetchState } from '@dude-devtools/contracts/hub';
import { appendFeed } from '../change-feed.js';
import { commit } from '../context.js';
import type { SaveSphereContext } from '../context.js';

/**
 * What the bookmark's two readers share (32-SS3, Milestone 898, PD-182): the wire shape of a `bookmarks` row, read for many items at once (the inbox list and the replica entities
 * route), and the one writer of the bookmark's change-feed row. The services that change a bookmark row (capture, the link-fetch job, the archive job) call `feedBookmark` in the same
 * transaction as their write, so a replica that pulls the feed always learns of the change.
 */
interface BookmarkRow {
  item_id: string;
  url: string;
  normalized_url: string;
  final_url: string | null;
  site_name: string | null;
  description: string | null;
  icon_sha256: string | null;
  image_sha256: string | null;
  fetch_state: SaveSphereBookmarkFetchState;
  fetch_error: string | null;
  fetched_at: string | null;
  archive_state: SaveSphereBookmarkArchiveState;
  archive_error: string | null;
}

const toBookmark = (row: BookmarkRow): SaveSphereBookmark => ({
  itemId: row.item_id, url: row.url, normalizedUrl: row.normalized_url, finalUrl: row.final_url, siteName: row.site_name, description: row.description,
  iconSha256: row.icon_sha256, imageSha256: row.image_sha256, fetchState: row.fetch_state, fetchError: row.fetch_error, fetchedAt: row.fetched_at, archiveState: row.archive_state, archiveError: row.archive_error,
});

/** The bookmark rows of these items (an item with none, or a non-bookmark, is absent), keyed by item id. Trashed items are included: the caller decides. */
export function loadBookmarks(ctx: SaveSphereContext, itemIds: readonly string[]): Map<string, SaveSphereBookmark> {
  const out = new Map<string, SaveSphereBookmark>();
  if (itemIds.length === 0) return out;
  const rows = ctx.db.prepare(
    `SELECT item_id, url, normalized_url, final_url, site_name, description, icon_sha256, image_sha256, fetch_state, fetch_error, fetched_at, archive_state, archive_error
     FROM bookmarks WHERE item_id IN (${itemIds.map(() => '?').join(', ')})`,
  ).all(...itemIds) as unknown as BookmarkRow[];
  for (const row of rows) out.set(row.item_id, toBookmark(row));
  return out;
}

/**
 * Writes the `bookmark` feed row of an item (an upsert whose id is the item's and whose revision is the item's current one; the bookmark has no revision of its own and a job's change does not move
 * the item). Runs its own transaction when called outside one, so a caller that already writes the row inside `commit` simply joins it.
 */
export function feedBookmark(ctx: SaveSphereContext, itemId: string): void {
  commit(ctx, () => {
    const row = ctx.db.prepare('SELECT revision FROM items WHERE id = ?').get(itemId) as { revision: number } | undefined;
    if (row === undefined) return;
    appendFeed(ctx.db, { kind: 'bookmark', id: itemId, op: 'upsert', revision: row.revision, at: ctx.now(), deviceId: null });
  });
}
