import type { HubPaths } from '../config/data-dir.js';
import { createSecretStore } from './secret-store.js';
import type { SecretStore, SecretStoreOptions } from './secret-store.js';

/**
 * The IMAP connector's secrets as the connector sees them (32-SS3, Milestone 909, PD-192). Like the Gmail and Microsoft adapters, ONE purpose, `savesphere.mail.imap`, holds a JSON map keyed by connection id:
 * `{ "v": 1, "secrets": { "<connection id>": "<app password>" } }`. The whole map is one protected blob (DPAPI LocalMachine on Windows, a mode-0600 file elsewhere), never in `savesphere.db`, a backup, a
 * diagnostics report, the audit log, a queue payload, an answer or an error; a restore onto another machine finds the password missing and the connector reports `auth-failed` until the owner enters it again.
 *
 * `auth/` and `server/` never import the secret store (`secrets.spec.ts` keeps that boundary); `run` builds this adapter and hands it to the connector structurally. Values are never logged or returned by `has`.
 */
export const IMAP_MAIL_PURPOSE = 'savesphere.mail.imap' as const;

export interface ImapMailSecrets {
  has(connectionId: string): boolean;
  /** The app password of a connection, or null; throws a value-free error when the stored map is unreadable. */
  getPassword(connectionId: string): string | null;
  putPassword(connectionId: string, password: string): void;
  /** True when an entry was removed; the purpose itself is deleted when the last entry goes. */
  deletePassword(connectionId: string): boolean;
}

const unreadable = (): Error => new Error('The stored IMAP password is unreadable or corrupt; enter the password again.');
/** An app password: any text without control characters (spaces are allowed: some providers display app passwords in groups). */
const PASSWORD_PATTERN = /^[^\x00-\x1f\x7f]{1,512}$/u;

export function createImapMailSecrets(store: Pick<SecretStore, 'get' | 'put' | 'delete' | 'status'>): ImapMailSecrets {
  const readMap = (): Record<string, string> => {
    let raw: Buffer | null;
    try { raw = store.get(IMAP_MAIL_PURPOSE); } catch { throw unreadable(); }
    if (raw === null) return {};
    try {
      const parsed = JSON.parse(raw.toString('utf8')) as { v?: unknown; secrets?: unknown };
      if (parsed.v !== 1 || typeof parsed.secrets !== 'object' || parsed.secrets === null || Array.isArray(parsed.secrets)) throw unreadable();
      const out: Record<string, string> = {};
      for (const [id, value] of Object.entries(parsed.secrets as Record<string, unknown>)) {
        if (typeof value !== 'string' || !PASSWORD_PATTERN.test(value)) throw unreadable();
        out[id] = value;
      }
      return out;
    } catch {
      throw unreadable();
    } finally {
      raw.fill(0);
    }
  };
  const writeMap = (map: Record<string, string>): void => {
    if (Object.keys(map).length === 0) { store.delete(IMAP_MAIL_PURPOSE); return; }
    store.put(IMAP_MAIL_PURPOSE, JSON.stringify({ v: 1, secrets: map }));
  };
  return {
    has: (id) => store.status()[IMAP_MAIL_PURPOSE].present && Object.prototype.hasOwnProperty.call(readMap(), id),
    getPassword: (id) => readMap()[id] ?? null,
    putPassword(id, password) {
      if (!PASSWORD_PATTERN.test(password)) throw new Error('The IMAP password is not valid.');
      const map = readMap();
      map[id] = password;
      writeMap(map);
    },
    deletePassword(id) {
      const map = readMap();
      if (!Object.prototype.hasOwnProperty.call(map, id)) return false;
      delete map[id];
      writeMap(map);
      return true;
    },
  };
}

/** The production adapter under `<configDir>/secrets/` (DPAPI on Windows, the 0600 file fallback elsewhere). */
export function defaultImapMailSecrets(paths: Pick<HubPaths, 'secretsDir'>, options: Omit<SecretStoreOptions, 'secretsDir'> = {}): ImapMailSecrets {
  return createImapMailSecrets(createSecretStore({ secretsDir: paths.secretsDir, ...options }));
}
