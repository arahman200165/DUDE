import type { HubPaths } from '../config/data-dir.js';
import { createSecretStore } from './secret-store.js';
import type { SecretStore, SecretStoreOptions } from './secret-store.js';

/**
 * The Microsoft Graph connector's secrets as the connector sees them (32-SS3, Milestone 908, PD-192). Like the Gmail adapter (`mail-google-store.ts`), ONE purpose, `savesphere.mail.microsoft`, holds a JSON map
 * keyed by connection id: `{ "v": 1, "tokens": { "<connection id>": "<refresh token>" } }`. Microsoft ROTATES a refresh token on use, so `putToken` is called on every refresh as well as at link time. The whole
 * map is one protected blob (DPAPI LocalMachine on Windows, a mode-0600 file elsewhere), never in `savesphere.db`, a backup, a diagnostics report, the audit log, an answer or an error; a restore onto another
 * machine finds the token missing and the connector reports `reauthorize-needed`. There is no client secret: a connection uses a PUBLIC client (the app registration's client id and PKCE).
 *
 * `auth/` and `server/` never import the secret store (`secrets.spec.ts` keeps that boundary); `run` builds this adapter and hands it to the connector structurally. Values are never logged or returned by `has`.
 */
export const MICROSOFT_MAIL_PURPOSE = 'savesphere.mail.microsoft' as const;

export interface MicrosoftMailSecrets {
  has(connectionId: string): boolean;
  /** The refresh token of a connection, or null; throws a value-free error when the stored map is unreadable. */
  getToken(connectionId: string): string | null;
  putToken(connectionId: string, token: string): void;
  /** True when an entry was removed; the purpose itself is deleted when the last entry goes. */
  deleteToken(connectionId: string): boolean;
}

const unreadable = (): Error => new Error('The stored Microsoft authorization is unreadable or corrupt; link the Microsoft account again.');
const TOKEN_PATTERN = /^[\x21-\x7e]{1,4096}$/;

export function createMicrosoftMailSecrets(store: Pick<SecretStore, 'get' | 'put' | 'delete' | 'status'>): MicrosoftMailSecrets {
  const readMap = (): Record<string, string> => {
    let raw: Buffer | null;
    try { raw = store.get(MICROSOFT_MAIL_PURPOSE); } catch { throw unreadable(); }
    if (raw === null) return {};
    try {
      const parsed = JSON.parse(raw.toString('utf8')) as { v?: unknown; tokens?: unknown };
      if (parsed.v !== 1 || typeof parsed.tokens !== 'object' || parsed.tokens === null || Array.isArray(parsed.tokens)) throw unreadable();
      const out: Record<string, string> = {};
      for (const [id, value] of Object.entries(parsed.tokens as Record<string, unknown>)) {
        if (typeof value !== 'string' || !TOKEN_PATTERN.test(value)) throw unreadable();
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
    if (Object.keys(map).length === 0) { store.delete(MICROSOFT_MAIL_PURPOSE); return; }
    store.put(MICROSOFT_MAIL_PURPOSE, JSON.stringify({ v: 1, tokens: map }));
  };
  return {
    has: (id) => store.status()[MICROSOFT_MAIL_PURPOSE].present && Object.prototype.hasOwnProperty.call(readMap(), id),
    getToken: (id) => readMap()[id] ?? null,
    putToken(id, token) {
      if (!TOKEN_PATTERN.test(token)) throw new Error('The Microsoft refresh token is not valid.');
      const map = readMap();
      map[id] = token;
      writeMap(map);
    },
    deleteToken(id) {
      const map = readMap();
      if (!Object.prototype.hasOwnProperty.call(map, id)) return false;
      delete map[id];
      writeMap(map);
      return true;
    },
  };
}

/** The production adapter under `<configDir>/secrets/` (DPAPI on Windows, the 0600 file fallback elsewhere). */
export function defaultMicrosoftMailSecrets(paths: Pick<HubPaths, 'secretsDir'>, options: Omit<SecretStoreOptions, 'secretsDir'> = {}): MicrosoftMailSecrets {
  return createMicrosoftMailSecrets(createSecretStore({ secretsDir: paths.secretsDir, ...options }));
}
