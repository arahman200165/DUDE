import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { openSqliteDatabase, quickCheck, runMigrations } from '@dude-devtools/sqlite-store';
import type { Db } from '@dude-devtools/sqlite-store';
import { REPLICA_MIGRATIONS } from './replica-migrations.js';

export const REPLICA_DB_FILE = 'savesphere-replica.db';

export type OpenReplicaResult =
  | { status: 'ready'; db: Db; path: string; schemaVersion: number }
  | { status: 'incompatible' | 'corrupt'; message: string; path: string };

/**
 * Opens (or creates) `<dir>/savesphere-replica.db` and applies its own numbered migrations (PD-169). It is a different file from `dude-devtools-device.db` with a
 * different migration sequence, so the device store's pre-upgrade `VACUUM INTO` never copies it; the replica's own upgrade backups go to `<dir>/backups-replica`.
 * `':memory:'` as `dir` gives a throwaway database (specs). A corrupt file is reported, never deleted: the replica is a cache of the Hub except for
 * unsynced local edits, so the caller (Milestone 878) decides whether to quarantine it.
 */
export function openReplicaDatabase(dir: string, options: { now?: () => Date; migrations?: typeof REPLICA_MIGRATIONS } = {}): OpenReplicaResult {
  const memory = dir === ':memory:';
  const file = memory ? ':memory:' : path.join(dir, REPLICA_DB_FILE);
  if (!memory) mkdirSync(dir, { recursive: true });
  let db: Db | undefined;
  try {
    db = openSqliteDatabase(file);
    if (!quickCheck(db)) {
      db.close();
      return { status: 'corrupt', message: 'The SaveSphere replica failed its integrity check.', path: file };
    }
  } catch (error) {
    try { db?.close(); } catch { /* ignore */ }
    return { status: 'corrupt', message: `The SaveSphere replica could not be opened: ${(error as Error).message}`, path: file };
  }
  // A changed shipped migration throws `MigrationChecksumError`: that is a build defect or tampering, so it is not turned into a result.
  let migrated: ReturnType<typeof runMigrations>;
  try {
    migrated = runMigrations(db, options.migrations ?? REPLICA_MIGRATIONS, { backupDir: memory ? '' : path.join(dir, 'backups-replica'), now: options.now ?? (() => new Date()) });
  } catch (error) {
    try { db.close(); } catch { /* ignore */ }
    throw error;
  }
  if (migrated.status === 'incompatible') {
    db.close();
    return { status: 'incompatible', message: `The SaveSphere replica needs a newer DUDE-DevTools (it requires reader ${migrated.minReaderVersion}, this build supports ${migrated.supported}).`, path: file };
  }
  return { status: 'ready', db, path: file, schemaVersion: migrated.to };
}
