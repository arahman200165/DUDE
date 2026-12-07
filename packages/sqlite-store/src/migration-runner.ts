import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { Db } from './sqlite.js';
import { transaction } from './sqlite.js';
import { checksumOf, latestVersion } from './migrations.js';
import type { Migration } from './migrations.js';

export type MigrationResult =
  | { status: 'ready'; from: number; to: number; backupPath?: string }
  | { status: 'incompatible'; storeVersion: number; minReaderVersion: number; supported: number };

export class MigrationChecksumError extends Error {
  constructor(readonly version: number, readonly expected: string, readonly actual: string) {
    super(`Migration ${version} was changed after it was applied (checksum mismatch).`);
    this.name = 'MigrationChecksumError';
  }
}

/**
 * The first migration must create `meta(key, value)` and
 * `schema_migrations(version, name, checksum, applied_at)`; the runner records progress there.
 */
export interface MigrationOptions {
  /** Directory for pre-upgrade VACUUM INTO backups; the caller chooses it (device store: `<dir>/backups`, Hub: `data/pre-migration`). */
  backupDir: string;
  now: () => Date;
  /** Newest backups to retain (default 3). */
  keepBackups?: number;
}

const BACKUP_RE = /^pre-v\d+-.*\.db$/;

function readMeta(db: Db, key: string): number {
  // `meta` does not exist on a fresh store.
  const exists = db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get();
  if (!exists) return 0;
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
  return row ? Number(row.value) || 0 : 0;
}

export function runMigrations(db: Db, migrations: readonly Migration[], options: MigrationOptions): MigrationResult {
  const keep = options.keepBackups ?? 3;
  const supported = latestVersion(migrations);
  const current = readMeta(db, 'schema_version');
  const minReader = readMeta(db, 'min_reader_version');
  if (minReader > supported) return { status: 'incompatible', storeVersion: current, minReaderVersion: minReader, supported };

  const sorted = [...migrations].sort((a, b) => a.version - b.version);
  if (current > 0) {
    const rows = db.prepare('SELECT version, checksum FROM schema_migrations').all() as Array<{ version: number; checksum: string }>;
    const applied = new Map(rows.map((r) => [r.version, r.checksum]));
    for (const m of sorted) {
      const stored = applied.get(m.version);
      if (stored !== undefined && stored !== checksumOf(m)) throw new MigrationChecksumError(m.version, stored, checksumOf(m));
    }
  }

  const pending = sorted.filter((m) => m.version > current);
  if (pending.length === 0) return { status: 'ready', from: current, to: current };

  let backupPath: string | undefined;
  if (current > 0) {
    mkdirSync(options.backupDir, { recursive: true });
    const stamp = options.now().toISOString().replace(/[:.]/g, '-');
    backupPath = path.join(options.backupDir, `pre-v${current}-${stamp}.db`);
    db.exec(`VACUUM INTO '${backupPath.replace(/'/g, "''")}'`);
    pruneBackups(options.backupDir, keep);
  }

  // The floor only ever rises: a later migration with a lower floor must not undo what an earlier one in this same run raised.
  let floor = minReader;
  for (const m of pending) {
    floor = Math.max(m.minReaderVersion, floor);
    const foreignKeysOff = m.foreignKeysOff === true;
    if (foreignKeysOff) {
      db.exec('PRAGMA foreign_keys = OFF');
      if ((db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys !== 0) throw new Error(`Migration ${m.version} needs foreign keys off but the connection is inside a transaction.`);
    }
    try {
      transaction(db, () => {
        db.exec(m.sql);
        if (foreignKeysOff) {
          const violations = db.prepare('PRAGMA foreign_key_check').all();
          if (violations.length > 0) throw new Error(`Migration ${m.version} left ${violations.length} foreign key violation(s).`);
        }
        db.prepare('INSERT INTO schema_migrations(version, name, checksum, applied_at) VALUES(?, ?, ?, ?)')
          .run(m.version, m.name, checksumOf(m), options.now().toISOString());
        const upsert = db.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
        upsert.run('schema_version', String(m.version));
        upsert.run('min_reader_version', String(floor));
      });
    } finally {
      if (foreignKeysOff) db.exec('PRAGMA foreign_keys = ON');
    }
  }
  return { status: 'ready', from: current, to: sorted[sorted.length - 1].version, ...(backupPath ? { backupPath } : {}) };
}

const stampOf = (name: string): string => name.replace(/^pre-v\d+-/, '');

function pruneBackups(dir: string, keep: number): void {
  const files = readdirSync(dir).filter((f) => BACKUP_RE.test(f)).sort((a, b) => stampOf(a).localeCompare(stampOf(b)));
  for (const f of files.slice(0, Math.max(0, files.length - keep))) rmSync(path.join(dir, f), { force: true });
}
