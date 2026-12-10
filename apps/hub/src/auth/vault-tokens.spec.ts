import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Db } from '@dude-devtools/sqlite-store';
import { openHubDb } from '../db/open-hub-db.js';
import { deactivateDevice } from '../devices/registry.js';
import { createSession, revokeAllSessions } from './sessions.js';
import { VAULT_TOKEN_PREFIX, hashVaultToken, mintVaultToken, resolveVaultToken, revokeAllVaultTokens, revokeVaultTokensForDevice, vaultTokenTtlMs } from './vault-tokens.js';

/** The vault token store (32-SS2, Milestone 883, PD-177): minting, resolving and every revocation path, without HTTP. */
const T0 = Date.parse('2026-12-06T00:00:00.000Z');
const closers: Array<() => void> = [];
afterEach(() => { while (closers.length > 0) closers.pop()!(); });

function hubDb(): Db {
  const root = mkdtempSync(path.join(os.tmpdir(), 'vault-tokens-'));
  const opened = openHubDb({ dbFile: path.join(root, 'data', 'dude-devtools.db'), preMigrationDir: path.join(root, 'data', 'pre-migration') });
  if (opened.status !== 'ready') throw new Error('expected ready');
  closers.push(() => opened.hub.close());
  const { db } = opened.hub;
  db.exec("INSERT INTO environment(environment_id, display_name, created_at) VALUES ('env', 'E', 't')");
  for (const id of ['d1', 'd2']) {
    db.exec(`INSERT INTO devices(device_id, environment_id, display_name, platform, app_version, capabilities_json, hub_eligible, protocol_version, registered_at)
      VALUES ('${id}', 'env', 'Phone', 'android', '1', '[]', 0, 1, '2026-10-01T00:00:00.000Z')`);
  }
  return db;
}

describe('vault tokens', () => {
  it('mints a dvt_ token with 256 random bits, stores only its hash and resolves it until expiry', () => {
    const db = hubDb();
    const minted = mintVaultToken(db, { deviceId: 'd1', now: T0 });
    expect(minted.token).toMatch(new RegExp(`^${VAULT_TOKEN_PREFIX}[A-Za-z0-9_-]{43}$`));
    expect(minted.expiresAt - minted.issuedAt).toBe(600_000);
    expect(db.prepare('SELECT token_hash FROM vault_tokens').all()).toEqual([{ token_hash: hashVaultToken(minted.token) }]);
    expect(resolveVaultToken(db, minted.token, T0 + 1)).toEqual({ tokenId: minted.tokenId, deviceId: 'd1', issuedAt: T0, expiresAt: T0 + 600_000 });
    expect(resolveVaultToken(db, minted.token, T0 + 600_000)).toBeNull();
    expect(resolveVaultToken(db, `${minted.token}x`, T0)).toBeNull();
    expect(resolveVaultToken(db, minted.token.replace(VAULT_TOKEN_PREFIX, 'ddt_'), T0)).toBeNull();
    expect(mintVaultToken(db, { deviceId: 'd1', now: T0 }).token).not.toBe(minted.token);
  });

  it('clamps the lifetime to one to fifteen minutes and defaults to ten', () => {
    expect([undefined, 0, 59, 60, 600, 900, 901, 100_000, Number.NaN].map(vaultTokenTtlMs)).toEqual([600_000, 60_000, 60_000, 60_000, 600_000, 900_000, 900_000, 900_000, 600_000]);
  });

  it('keeps one live token per device: a new mint revokes the old one and not another device’s', () => {
    const db = hubDb();
    const a1 = mintVaultToken(db, { deviceId: 'd1', now: T0 });
    const b = mintVaultToken(db, { deviceId: 'd2', now: T0 });
    const a2 = mintVaultToken(db, { deviceId: 'd1', now: T0 + 1000 });
    expect(resolveVaultToken(db, a1.token, T0 + 2000)).toBeNull();
    expect(resolveVaultToken(db, a2.token, T0 + 2000)?.deviceId).toBe('d1');
    expect(resolveVaultToken(db, b.token, T0 + 2000)?.deviceId).toBe('d2');
  });

  it('ends with the device (revoke or unenroll), a device revoke helper, a revoke of every token and a revoke of every session', () => {
    const db = hubDb();
    const live = (token: string): boolean => resolveVaultToken(db, token, T0 + 1000) !== null;
    let a = mintVaultToken(db, { deviceId: 'd1', now: T0 });
    let b = mintVaultToken(db, { deviceId: 'd2', now: T0 });
    expect(deactivateDevice(db, 'd1', 'revoked', T0)).not.toBeNull();
    expect([live(a.token), live(b.token)]).toEqual([false, true]);
    expect(revokeVaultTokensForDevice(db, 'd2', T0)).toBe(1);
    expect(live(b.token)).toBe(false);
    expect(revokeVaultTokensForDevice(db, 'd2', T0)).toBe(0);

    a = mintVaultToken(db, { deviceId: 'd2', now: T0 });
    expect(revokeAllVaultTokens(db, T0)).toBe(1);
    expect(live(a.token)).toBe(false);

    b = mintVaultToken(db, { deviceId: 'd2', now: T0 });
    db.exec("INSERT INTO owner(owner_id, environment_id, display_name, created_at) VALUES ('o1', 'env', 'Ada', 't')");
    createSession(db, { ownerId: 'o1', kind: 'cookie', now: T0 });
    expect(revokeAllSessions(db, 'o1', undefined, T0)).toHaveLength(1);
    expect(live(b.token)).toBe(false);
  });

  it('prunes tokens that expired more than an hour ago when it mints', () => {
    const db = hubDb();
    mintVaultToken(db, { deviceId: 'd1', now: T0 });
    mintVaultToken(db, { deviceId: 'd2', now: T0 + 3 * 3600_000 });
    expect(db.prepare('SELECT device_id FROM vault_tokens').all()).toEqual([{ device_id: 'd2' }]);
  });
});
