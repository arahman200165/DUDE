import type { Migration } from '@dude-devtools/sqlite-store';

/**
 * SaveSphere content store schema v13 (32-SS2, Milestone 885, PD-178, PD-179): the complete-export job table. One row per export the owner started.
 * `export_jobs` is SCRUBBED from backups (`SAVESPHERE_SCRUBBED_TABLES`): the export FILES are never backed up (they sit in `storage/exports`, which a backup does
 * not carry), so a restored Hub must not list a job whose file is not there. Rows hold counts, bytes, the package SHA-256 and the file NAME under the exports
 * directory (never a path, never a title, a passphrase or a key). `status` is `running` (the one export in flight; a Hub that restarts marks a leftover
 * `running` row `failed` with `interrupted`), `complete` or `failed`. `with_secrets` records that the package holds the encrypted vault part. The import
 * side of the round trip (Milestone 886) records its own outcomes in the audit log and adds its own table in a later migration only if it needs one.
 * Never edit once shipped.
 */
export const saveSphereMigration0013: Migration = {
  version: 13,
  name: 'export',
  minReaderVersion: 13,
  sql: `
CREATE TABLE export_jobs (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 64),
  created_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('running', 'complete', 'failed')),
  with_secrets INTEGER NOT NULL CHECK (with_secrets IN (0, 1)),
  items INTEGER NOT NULL DEFAULT 0 CHECK (items >= 0),
  collections INTEGER NOT NULL DEFAULT 0 CHECK (collections >= 0),
  tags INTEGER NOT NULL DEFAULT 0 CHECK (tags >= 0),
  links INTEGER NOT NULL DEFAULT 0 CHECK (links >= 0),
  attachments INTEGER NOT NULL DEFAULT 0 CHECK (attachments >= 0),
  parts INTEGER NOT NULL DEFAULT 0 CHECK (parts >= 0),
  secret_items INTEGER NOT NULL DEFAULT 0 CHECK (secret_items >= 0),
  bytes INTEGER NOT NULL DEFAULT 0 CHECK (bytes >= 0),
  sha256 TEXT CHECK (sha256 IS NULL OR length(sha256) = 64),
  file TEXT CHECK (file IS NULL OR length(file) BETWEEN 1 AND 255),
  error TEXT CHECK (error IS NULL OR length(error) <= 64)
) STRICT, WITHOUT ROWID;
CREATE INDEX idx_export_jobs_created ON export_jobs(created_at DESC, id);
`,
};
