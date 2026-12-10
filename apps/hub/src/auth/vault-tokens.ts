import { createHash, randomBytes } from 'node:crypto';
import { transaction } from '@dude-devtools/sqlite-store';
import type { Db } from '@dude-devtools/sqlite-store';
import { SAVESPHERE_VAULT_TOKEN_SCOPE, SAVESPHERE_VAULT_TOKEN_TTL_SECONDS, VAULT_TOKEN_PREFIX } from '@dude-devtools/contracts/hub';

/**
 * The Android vault token (32-SS2, Milestone 883, PD-177): a short-lived, vault-scoped bearer (`dvt_` plus 256 random bits) minted by `POST
 * /api/v1/savesphere/vault/token` from a DEVICE credential plus the owner password. Only its SHA-256 is stored (`vault_tokens`, `dude-devtools.db` migration 0014, scrubbed
 * from backups); the raw token is returned once. It authorizes the vault routes and nothing else: `OWNER_BEARER_RESOLVERS` and `requireDevice` never consult it
 * (they refuse it with 403), and only `createRequireVaultCaller` (`server/routes/savesphere-vault.ts`) resolves it.
 *
 * One active token per device: minting revokes the device's earlier ones. A token is dead at its expiry, after `revokeVaultTokensForDevice` (a device revoke or
 * unenroll) or `revokeAllVaultTokens` (an owner password change or a revoke of every session), and as soon as its device is no longer active. The token's public
 * `tokenId` is a random id that appears nowhere but the audit trail and the vault step-up binding.
 */
export { VAULT_TOKEN_PREFIX };
const TOKEN_BODY = /^[A-Za-z0-9_-]{43}$/;
const iso = (ms: number): string => new Date(ms).toISOString();
export const hashVaultToken = (raw: string): string => createHash('sha256').update(raw).digest('hex');

export interface MintedVaultToken {
  /** The raw credential, returned once. */
  token: string;
  tokenId: string;
  issuedAt: number;
  expiresAt: number;
}

/** The lifetime in milliseconds: the default when absent, otherwise clamped to the contract's bounds. */
export function vaultTokenTtlMs(ttlSeconds: number | undefined): number {
  const { default: fallback, min, max } = SAVESPHERE_VAULT_TOKEN_TTL_SECONDS;
  const seconds = ttlSeconds === undefined || !Number.isFinite(ttlSeconds) ? fallback : Math.min(max, Math.max(min, Math.trunc(ttlSeconds)));
  return seconds * 1000;
}

/** Mints a token for an (already verified) device and revokes the device's earlier ones. The caller checked the password and audits. */
export function mintVaultToken(db: Db, input: { deviceId: string; now: number; ttlSeconds?: number }): MintedVaultToken {
  const token = `${VAULT_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
  const tokenId = randomBytes(12).toString('base64url');
  const expiresAt = input.now + vaultTokenTtlMs(input.ttlSeconds);
  transaction(db, () => {
    db.prepare('UPDATE vault_tokens SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL').run(iso(input.now), input.deviceId);
    db.prepare('INSERT INTO vault_tokens(token_hash, token_id, device_id, scope, issued_at, expires_at, revoked_at) VALUES(?, ?, ?, ?, ?, ?, NULL)').run(
      hashVaultToken(token), tokenId, input.deviceId, SAVESPHERE_VAULT_TOKEN_SCOPE, iso(input.now), iso(expiresAt),
    );
    db.prepare('DELETE FROM vault_tokens WHERE expires_at <= ?').run(iso(input.now - 3600_000));
  });
  return { token, tokenId, issuedAt: input.now, expiresAt };
}

export interface VaultTokenContext { tokenId: string; deviceId: string; issuedAt: number; expiresAt: number }

/** The live token behind a raw credential: unexpired, unrevoked, scope `vault`, its device still active. Anything else is null. */
export function resolveVaultToken(db: Db, raw: string, now: number): VaultTokenContext | null {
  if (typeof raw !== 'string' || !raw.startsWith(VAULT_TOKEN_PREFIX) || !TOKEN_BODY.test(raw.slice(VAULT_TOKEN_PREFIX.length))) return null;
  const row = db
    .prepare(
      `SELECT t.token_id AS token_id, t.device_id AS device_id, t.issued_at AS issued_at, t.expires_at AS expires_at FROM vault_tokens t
       JOIN devices d ON d.device_id = t.device_id
       WHERE t.token_hash = ? AND t.scope = 'vault' AND t.revoked_at IS NULL AND t.expires_at > ?
         AND d.kind = 'desktop' AND d.revoked_at IS NULL AND d.unenrolled_at IS NULL AND d.needs_re_pair = 0`,
    )
    .get(hashVaultToken(raw), iso(now)) as { token_id: string; device_id: string; issued_at: string; expires_at: string } | undefined;
  return row ? { tokenId: row.token_id, deviceId: row.device_id, issuedAt: Date.parse(row.issued_at), expiresAt: Date.parse(row.expires_at) } : null;
}

/** Revokes every live token of a device (a device revoke or unenroll). Returns how many. */
export function revokeVaultTokensForDevice(db: Db, deviceId: string, now: number): number {
  return Number(db.prepare('UPDATE vault_tokens SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL').run(iso(now), deviceId).changes);
}

/** Revokes every live token (an owner password change, a recovery, a reset or a revoke of all sessions). Returns how many. */
export function revokeAllVaultTokens(db: Db, now: number): number {
  return Number(db.prepare('UPDATE vault_tokens SET revoked_at = ? WHERE revoked_at IS NULL').run(iso(now)).changes);
}
