import { INGEST_ORIGINS_MAX, isIngestOrigin } from '@dude-devtools/contracts/hub';
import { transaction } from '@dude-devtools/sqlite-store';
import type { Db } from '@dude-devtools/sqlite-store';
import { appendAuditOutbox, drainAuditOutbox } from '../savesphere-db/audit-outbox.js';
import type { AuditInput } from '../security/audit.js';
import { newId } from '../util/ids.js';

/** The `settings` key (`savesphere.db`, kept in backups) that holds the JSON array of allowed extension origins. */
export const INGEST_ORIGINS_SETTING_KEY = 'ingest.extension-origins';

export interface ExtensionOriginStoreOptions {
  /** `savesphere.db`. */
  db: Db;
  /** `dude-devtools.db`'s audit writer; the event travels through the outbox of `savesphere.db` like the token events. */
  hubDb: Db;
  auditWriter: (input: AuditInput) => void;
  now: () => number;
}

export type SetOriginsResult = { status: 'ok'; origins: string[]; added: number; removed: number } | { status: 'invalid' };

export interface ExtensionOriginStore {
  /** The allowed origins, sorted. */
  list(): string[];
  /** Exact, case-sensitive membership of the allowlist: no prefix, no wildcard, no normalization, so `chrome-extension://abc` never allows `chrome-extension://abcd`. */
  isAllowed(origin: string): boolean;
  /** Replaces the list (every entry an exact `chrome-extension://` or `moz-extension://` origin, no duplicates, at most 25) and audits `savesphere.ingest-origin-changed` with counts only. */
  set(ownerId: string, origins: readonly string[]): SetOriginsResult;
}

/**
 * The extension-origin allowlist of the ingest namespace (32-SS3, Milestone 895, PD-189, PD-199). Origins are not secrets, but changing the list changes which sites may use a bearer
 * ingest token across origins, so a change is an audited, owner-only, step-up action. Nothing outside `/api/v1/ingest/` ever consults this store.
 */
export function createExtensionOriginStore(options: ExtensionOriginStoreOptions): ExtensionOriginStore {
  const { db, now } = options;
  const drain = (): void => {
    try { drainAuditOutbox(db, options.hubDb, options.auditWriter, now); } catch { /* retried by the next drain and by the start-up drain */ }
  };

  function read(): string[] {
    try {
      const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(INGEST_ORIGINS_SETTING_KEY) as { value: string } | undefined;
      if (row === undefined) return [];
      const parsed: unknown = JSON.parse(row.value);
      // Whatever else is stored (never written by this code) is dropped, so the list can only ever hold well-formed extension origins.
      return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string' && isIngestOrigin(entry)).sort() : [];
    } catch {
      return [];
    }
  }

  return {
    list: read,
    isAllowed: (origin) => read().includes(origin),
    set(ownerId, origins) {
      if (origins.length > INGEST_ORIGINS_MAX || origins.some((origin) => typeof origin !== 'string' || !isIngestOrigin(origin)) || new Set(origins).size !== origins.length) return { status: 'invalid' };
      const next = [...origins].sort();
      const at = now();
      let added = 0;
      let removed = 0;
      transaction(db, () => {
        const before = new Set(read());
        added = next.filter((origin) => !before.has(origin)).length;
        removed = [...before].filter((origin) => !next.includes(origin)).length;
        db.prepare('INSERT INTO settings(key, value, updated_at) VALUES(?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
          .run(INGEST_ORIGINS_SETTING_KEY, JSON.stringify(next), new Date(at).toISOString());
        appendAuditOutbox(db, {
          event: 'savesphere.ingest-origin-changed', actorKind: 'owner', actorId: ownerId, dedupeKey: `ingest.origins:${newId(now)}`, now: at,
          detail: { count: next.length, added, removed },
        });
      });
      drain();
      return { status: 'ok', origins: next, added, removed };
    },
  };
}
