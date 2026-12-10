import type { Migration } from '@dude-devtools/sqlite-store';

/**
 * SaveSphere content store schema v12 (32-SS2, Milestone 882, PD-156, PD-175, PD-176): the vault. Four tables, all of them CIPHERTEXT ONLY.
 *
 * `vault_header` (one row, `id = 1`, KEPT in backups): the format `version`, the recovery wrap (`recovery_salt` and `recovery_wrap`: the 256-bit data key sealed
 * under a key derived from the one-time printable recovery key), a `key_check` (a known constant sealed under the data key, so a wrong key is told apart from
 * corrupt content) and the `created_at` and `rotated_at` stamps. It carries no key in the clear and nothing the Hub could open without the recovery key.
 * `vault_primary_wrap` (one row, SCRUBBED from backups, `SAVESPHERE_SCRUBBED_TABLES`): the same data key sealed under the MACHINE key, which lives in the Hub
 * secret store (DPAPI LocalMachine, or a mode-0600 file on Linux and Docker). It is a separate table, not a column, because the backup scrub empties whole tables;
 * a restored Hub therefore has a header but no primary wrap and asks for the recovery key (`recovery-required`), which rewraps the data key under its own machine.
 * `vault_items` (KEPT as ciphertext): the item type (`secure-note`, `credential`, `id-record`, the closed PD-156 set), the title and the body as two separate
 * XChaCha20-Poly1305 records (24-byte nonce each, the id and revision bound in as associated data), a writer-incremented `revision`, the stamps and `trashed_at`.
 * `vault_revisions` (KEPT as ciphertext): the previous states of an item (the same two records, still valid under their own revision's associated data), bounded by
 * the service to the most recent ten per item and cascading with the item.
 *
 * Isolation (PD-176): there is NO trigger on any vault table, so nothing is written to `change_feed`, `tombstones` or `item_revisions`; there is no full-text
 * table over them; the replica routes and the document socket never read them. A spec asserts all of it by schema inspection.
 * Never edit once shipped.
 */
export const saveSphereMigration0012: Migration = {
  version: 12,
  name: 'vault',
  minReaderVersion: 12,
  sql: `
CREATE TABLE vault_header (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  version INTEGER NOT NULL CHECK (version >= 1),
  kdf TEXT NOT NULL CHECK (kdf IN ('hkdf-sha256')),
  recovery_salt BLOB NOT NULL CHECK (length(recovery_salt) = 16),
  recovery_wrap BLOB NOT NULL CHECK (length(recovery_wrap) = 72),
  key_check BLOB NOT NULL CHECK (length(key_check) BETWEEN 40 AND 128),
  created_at TEXT NOT NULL,
  rotated_at TEXT
) STRICT;
CREATE TABLE vault_primary_wrap (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  wrap BLOB NOT NULL CHECK (length(wrap) = 72),
  created_at TEXT NOT NULL
) STRICT;
CREATE TABLE vault_items (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 64),
  type TEXT NOT NULL CHECK (type IN ('secure-note', 'credential', 'id-record')),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  title_nonce BLOB NOT NULL CHECK (length(title_nonce) = 24),
  title_ciphertext BLOB NOT NULL CHECK (length(title_ciphertext) >= 16),
  nonce BLOB NOT NULL CHECK (length(nonce) = 24),
  ciphertext BLOB NOT NULL CHECK (length(ciphertext) >= 16),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  trashed_at TEXT
) STRICT, WITHOUT ROWID;
CREATE INDEX idx_vault_items_updated ON vault_items(updated_at DESC, id);
CREATE TABLE vault_revisions (
  item_id TEXT NOT NULL REFERENCES vault_items(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  title_nonce BLOB NOT NULL CHECK (length(title_nonce) = 24),
  title_ciphertext BLOB NOT NULL CHECK (length(title_ciphertext) >= 16),
  nonce BLOB NOT NULL CHECK (length(nonce) = 24),
  ciphertext BLOB NOT NULL CHECK (length(ciphertext) >= 16),
  created_at TEXT NOT NULL,
  PRIMARY KEY (item_id, revision)
) STRICT, WITHOUT ROWID;
`,
};
