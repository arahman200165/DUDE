import type { HubPaths } from '../config/data-dir.js';
import { createSecretStore } from './secret-store.js';
import type { SecretStore, SecretStoreOptions } from './secret-store.js';

/**
 * The Gmail connector's secrets as the connector sees them (32-SS3, Milestone 907, PD-192). The Hub's secret purposes are a closed, single-valued list, so ONE purpose, `savesphere.mail.google`, holds a
 * JSON map keyed by connection id: `{ "v": 1, "tokens": { "<connection id>": "<refresh token>" } }`. The whole map is one protected blob (DPAPI LocalMachine on Windows, a mode-0600 file elsewhere),
 * never in `savesphere.db`, a backup, a diagnostics report, the audit log, an answer or an error; the secret store is never part of a backup, so a restore onto another machine finds the token
 * missing and the connector reports `reauthorize-needed`.
 *
 * `auth/` and `server/` never import the secret store (`secrets.spec.ts` keeps that boundary); `run` builds this adapter and hands it to the connector structurally. It also reads the Google OAuth
 * client SECRET (the sign-in client's, purpose `oidc.clientSecret`) because the Gmail consent reuses the owner's own client; it never writes it. Values are never logged or returned by `has`.
 */
export const GOOGLE_MAIL_PURPOSE = 'savesphere.mail.google' as const;

export interface GoogleMailSecrets {
  has(connectionId: string): boolean;
  /** The refresh token of a connection, or null; throws a value-free error when the stored map is unreadable. */
  getToken(connectionId: string): string | null;
  putToken(connectionId: string, token: string): void;
  /** True when an entry was removed; the purpose itself is deleted when the last entry goes. */
  deleteToken(connectionId: string): boolean;
  /** The Google OAuth client secret of the sign-in client, or null when none is stored; throws a value-free error when it cannot be read. */
  readClientSecret(): string | null;
}

const unreadable = (): Error => new Error('The stored Gmail authorization is unreadable or corrupt; link the Google account again.');
const TOKEN_PATTERN = /^[\x21-\x7e]{1,2048}$/;

export function createGoogleMailSecrets(store: Pick<SecretStore, 'get' | 'put' | 'delete' | 'status' | 'getText'>): GoogleMailSecrets {
  const readMap = (): Record<string, string> => {
    let raw: Buffer | null;
    try { raw = store.get(GOOGLE_MAIL_PURPOSE); } catch { throw unreadable(); }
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
    if (Object.keys(map).length === 0) { store.delete(GOOGLE_MAIL_PURPOSE); return; }
    store.put(GOOGLE_MAIL_PURPOSE, JSON.stringify({ v: 1, tokens: map }));
  };
  return {
    has: (id) => store.status()[GOOGLE_MAIL_PURPOSE].present && Object.prototype.hasOwnProperty.call(readMap(), id),
    getToken: (id) => readMap()[id] ?? null,
    putToken(id, token) {
      if (!TOKEN_PATTERN.test(token)) throw new Error('The Gmail refresh token is not valid.');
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
    readClientSecret() {
      let value: string | null;
      try { value = store.getText('oidc.clientSecret'); } catch { throw unreadable(); }
      const secret = value?.trim() ?? '';
      return secret.length === 0 ? null : secret;
    },
  };
}

/** The production adapter under `<configDir>/secrets/` (DPAPI on Windows, the 0600 file fallback elsewhere). */
export function defaultGoogleMailSecrets(paths: Pick<HubPaths, 'secretsDir'>, options: Omit<SecretStoreOptions, 'secretsDir'> = {}): GoogleMailSecrets {
  return createGoogleMailSecrets(createSecretStore({ secretsDir: paths.secretsDir, ...options }));
}
