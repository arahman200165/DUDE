import type { Migration } from '@dude-devtools/sqlite-store';

/**
 * 32-SS2 Android vault access (Milestone 883, PD-177). `vault_tokens` holds the short-lived, vault-scoped bearer the Android app gets after it re-enters the owner
 * password: only the SHA-256 of the token is stored (the token is returned once and lives in the phone's memory), with the device that asked for it, the scope
 * (`vault`, the only one: the token authorizes the `/api/v1/savesphere/vault` routes and nothing else), the issue and expiry times (default 10 minutes, at most 15)
 * and `revoked_at`. A device revoke, an unenroll and an owner password change or session revoke-all set `revoked_at`; a token is also dead once its device is no
 * longer active. The table is SCRUBBED from backups and cleared on restore (`backup/snapshot.ts`): a token must never survive a restore. A new table only, so the
 * reader floor stays where earlier migrations left it.
 */
export const migration0014: Migration = {
  version: 14,
  name: 'vault-tokens',
  minReaderVersion: 1,
  sql: `
CREATE TABLE vault_tokens (
  token_hash TEXT PRIMARY KEY,
  token_id TEXT NOT NULL UNIQUE,
  device_id TEXT NOT NULL REFERENCES devices(device_id),
  scope TEXT NOT NULL CHECK (scope = 'vault'),
  issued_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
) STRICT;
CREATE INDEX vault_tokens_device ON vault_tokens(device_id);
`,
};
