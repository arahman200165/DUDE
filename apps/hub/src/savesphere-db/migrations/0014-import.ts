import type { Migration } from '@dude-devtools/sqlite-store';

/**
 * SaveSphere content store schema v14 (32-SS2, Milestone 886, PD-178, PD-179): the verified-import job table, the sibling of `export_jobs` (migration 0013). One row
 * per import the owner started; there is no row for a preview, which writes nothing. `import_jobs` is SCRUBBED from backups (`SAVESPHERE_SCRUBBED_TABLES`): it is a
 * short history of what an import did on THIS Hub, not content, and a restored Hub must not list an import it never ran. Rows hold counts, bytes, the export id of the
 * package manifest (an identifier), the closed mode and the closed refusal code in `error` (never a title, a name, a path, a passphrase or a message). `status` is
 * `running` (the one import in flight; a Hub that restarts marks a leftover `running` row `failed` with `interrupted`), `complete` or `failed`. `with_secrets` records
 * that vault items were imported (and `secret_items` how many); a package whose vault part was skipped records 0. The imported content itself lives in the ordinary
 * item, collection, tag, link, attachment, document and vault tables, written through the same services as every other change.
 * Never edit once shipped.
 */
export const saveSphereMigration0014: Migration = {
  version: 14,
  name: 'import',
  minReaderVersion: 14,
  sql: `
CREATE TABLE import_jobs (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 64),
  created_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('running', 'complete', 'failed')),
  mode TEXT NOT NULL CHECK (mode IN ('into-empty', 'merge-as-copies')),
  export_id TEXT CHECK (export_id IS NULL OR length(export_id) <= 64),
  with_secrets INTEGER NOT NULL DEFAULT 0 CHECK (with_secrets IN (0, 1)),
  items INTEGER NOT NULL DEFAULT 0 CHECK (items >= 0),
  collections INTEGER NOT NULL DEFAULT 0 CHECK (collections >= 0),
  tags INTEGER NOT NULL DEFAULT 0 CHECK (tags >= 0),
  links INTEGER NOT NULL DEFAULT 0 CHECK (links >= 0),
  attachments INTEGER NOT NULL DEFAULT 0 CHECK (attachments >= 0),
  originals INTEGER NOT NULL DEFAULT 0 CHECK (originals >= 0),
  secret_items INTEGER NOT NULL DEFAULT 0 CHECK (secret_items >= 0),
  bytes INTEGER NOT NULL DEFAULT 0 CHECK (bytes >= 0),
  error TEXT CHECK (error IS NULL OR length(error) <= 64)
) STRICT, WITHOUT ROWID;
CREATE INDEX idx_import_jobs_created ON import_jobs(created_at DESC, id);
`,
};
