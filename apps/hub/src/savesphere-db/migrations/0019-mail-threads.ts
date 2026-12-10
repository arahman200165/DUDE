import type { Migration } from '@dude-devtools/sqlite-store';

/**
 * SaveSphere content store schema v19 (32-SS3, Milestone 905, PD-192): the mail pipeline's thread map. Timestamps are ISO-8601 UTC TEXT written by the Hub, like every table since 0006. Both
 * tables are kept content (`SAVESPHERE_KEPT_TABLES`): a restored Hub must still know which note a thread lives in and which Message-IDs it has seen, or the next reply would start a second note and
 * a redelivered message would be added a second time. Neither is in the change feed (a replica never sees mail bookkeeping; the note itself replicates as any note does).
 *
 * `mail_threads`: one row per thread, `thread_key` the thread's root Message-ID (normalized: lower case, no angle brackets; the first id of `References`, else `In-Reply-To`, else the message's own, or a
 * synthetic `no-id-...@dude.invalid` for a message without one). `item_id` is the note the thread is (cascade: a purged note forgets its thread, so a later reply starts a new note), `last_message_id`
 * the newest message added to it and `updated_at` when. One note per thread, one thread per note at a time: a note in the trash is never appended to (a capture never resurfaces the trash), so
 * the service REPLACES the row's `item_id` when it starts a fresh note for the same key; the index on `item_id` finds a note's thread.
 *
 * `mail_messages`: one row per message captured, `message_id` UNIQUE (the primary key) because the Message-ID is the dedupe key (PD-185): a message seen again by another channel adds no section.
 * `thread_key` names its thread and `item_id` the note; like `mail_threads` it cascades from `items`. There is no foreign key between the two tables, because the thread row is replaced in place.
 * The ids are bounded by length, not by shape: the service normalizes them. Never edit once shipped.
 */
export const saveSphereMigration0019: Migration = {
  version: 19,
  name: 'mail-threads',
  minReaderVersion: 19,
  sql: `
CREATE TABLE mail_threads (
  thread_key TEXT PRIMARY KEY CHECK (length(thread_key) BETWEEN 1 AND 512),
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  last_message_id TEXT NOT NULL CHECK (length(last_message_id) BETWEEN 1 AND 512),
  updated_at TEXT NOT NULL
) STRICT, WITHOUT ROWID;
CREATE INDEX idx_mail_threads_item ON mail_threads(item_id);
CREATE TABLE mail_messages (
  message_id TEXT PRIMARY KEY CHECK (length(message_id) BETWEEN 1 AND 512),
  thread_key TEXT NOT NULL CHECK (length(thread_key) BETWEEN 1 AND 512),
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL
) STRICT, WITHOUT ROWID;
CREATE INDEX idx_mail_messages_item ON mail_messages(item_id);
`,
};
