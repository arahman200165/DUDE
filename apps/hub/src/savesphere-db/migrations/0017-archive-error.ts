import type { Migration } from '@dude-devtools/sqlite-store';

/**
 * SaveSphere content store schema v17 (32-SS3, Milestone 897, PD-191): `bookmarks.archive_error`. The archive state of a bookmark (`none`, `pending`, `done`, `failed`, `refused`, migration
 * 0016) says WHAT happened; this column says WHY an archive did not, as one closed code (`SAVESPHERE_ARCHIVE_ERROR_CODES` in `@dude-devtools/contracts`: `needs-yt-dlp`, `needs-js-runtime`,
 * `needs-sign-in`, `timeout`, `too-large`, ...), so the item can state it ("needs a JavaScript runtime"). It is never a message, a URL or an address, like `fetch_error`; it is NULL
 * unless the state is `failed` or `refused`. The code's set is closed in the contract and enforced by the writer, not by a CHECK (a new reason must not need a table rebuild). An
 * `ALTER TABLE ... ADD COLUMN` needs no rebuild; existing rows get NULL. Never edit once shipped.
 */
export const saveSphereMigration0017: Migration = {
  version: 17,
  name: 'archive-error',
  minReaderVersion: 17,
  sql: `
ALTER TABLE bookmarks ADD COLUMN archive_error TEXT CHECK (archive_error IS NULL OR length(archive_error) <= 64);
`,
};
