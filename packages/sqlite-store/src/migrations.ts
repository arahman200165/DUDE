import { createHash } from 'node:crypto';

export interface Migration {
  version: number;
  name: string;
  /** Oldest reader version that can still read the store after this step. */
  minReaderVersion: number;
  sql: string;
  /**
   * Run this migration with `PRAGMA foreign_keys = OFF` (SQLite's documented table-rebuild procedure). `PRAGMA foreign_keys` is a no-op inside a transaction,
   * so the runner switches it off BEFORE the migration's transaction, runs `PRAGMA foreign_key_check` inside it (any violation rolls the migration back) and
   * switches it on again afterwards. Needed only by a migration that drops and recreates a table other tables reference: with enforcement on, the implicit
   * `DELETE` of the `DROP TABLE` would cascade into (or be refused by) the child rows.
   */
  foreignKeysOff?: boolean;
}

export const checksumOf = (migration: Migration): string => createHash('sha256').update(migration.sql).digest('hex');

export const latestVersion = (migrations: readonly Migration[]): number => migrations.reduce((m, x) => Math.max(m, x.version), 0);
