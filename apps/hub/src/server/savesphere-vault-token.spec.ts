import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { Value } from 'typebox/value';
import { HubApiError } from '@dude-devtools/api-client';
import { SAVESPHERE_VAULT_TOKEN_TTL_SECONDS, SaveSphereVaultTokenResponse, VAULT_TOKEN_PREFIX } from '@dude-devtools/contracts/hub';
import { STEP_UP_WINDOW_MS } from '../auth/sessions.js';
import { deactivateDevice } from '../devices/registry.js';
import { OWNER_PASSWORD, V, asBearer, asOwner, auditRows, bearerClient, codeOf, mintVaultToken, reasonOf, startVaultHub, vaultDevice } from './savesphere-vault-test-helpers.js';
import type { VaultDevice } from './savesphere-vault-test-helpers.js';
import { startUploadHub } from './uploads-test-helpers.js';
import type { UploadHub } from './uploads-test-helpers.js';

/**
 * The Android vault token (32-SS2, Milestone 883, PD-177): minted from a DEVICE credential plus the owner password through the owner-password throttle, vault-scoped,
 * short-lived and revocable. Proven here: the credential matrix (the token opens ONLY the vault routes it lists and never an owner route; a device token alone opens nothing
 * but the mint), minting as the unlock step-up, the shared lockout, expiry and every revocation path, the audit rows (ids and reason codes only) and the typed client. The
 * vault itself is specced in `savesphere-vault-routes.spec.ts`.
 */
const open: UploadHub[] = [];
const start = async (): Promise<UploadHub> => {
  const hub = await startVaultHub();
  open.push(hub);
  return hub;
};
afterEach(async () => { while (open.length > 0) await open.pop()!.close(); });

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
const created = async (hub: UploadHub): Promise<void> => { expect((await asOwner(hub, 'POST', `${V}/create`, {})).status).toBe(200); };
const tokenRows = (hub: UploadHub): Array<Record<string, unknown>> => hub.hub.hub.db.prepare('SELECT * FROM vault_tokens').all() as never;
const mintBody = (hub: UploadHub, dev: VaultDevice, body: unknown) => asBearer(hub, dev.token, 'POST', `${V}/token`, body);

describe('minting the vault token', () => {
  it('needs the device token and the owner password, returns a schema-valid token once and stores only its hash', async () => {
    const hub = await start();
    const dev = await vaultDevice(hub);
    const at = hub.clock.t;
    const { token, res } = await mintVaultToken(hub, dev);
    expect(Value.Check(SaveSphereVaultTokenResponse, res.json)).toBe(true);
    expect(token).toMatch(new RegExp(`^${VAULT_TOKEN_PREFIX}[A-Za-z0-9_-]{43}$`));
    expect(res.json).toMatchObject({ scope: 'vault', expiresAt: new Date(at + 600_000).toISOString(), unlockUntil: new Date(at + STEP_UP_WINDOW_MS).toISOString() });
    expect(res.raw.headers['cache-control']).toContain('no-store');
    const rows = tokenRows(hub);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ token_hash: sha256(token), device_id: dev.id, scope: 'vault', revoked_at: null, issued_at: new Date(at).toISOString() });
    // Neither the token nor the password is anywhere in the Hub database rows or the audit trail.
    expect(JSON.stringify(rows)).not.toContain(token);
    const events = auditRows(hub, 'savesphere.vault-token-%');
    expect(events.map((e) => [e.event, e.outcome, e.actor_kind, e.actor_id])).toEqual([['savesphere.vault-token-minted', 'success', 'device', dev.id]]);
    expect(JSON.parse(events[0]!.detail_json)).toMatchObject({ deviceId: dev.id, ttlSeconds: 600 });
    const everything = JSON.stringify(hub.hub.hub.db.prepare('SELECT * FROM audit_events').all());
    expect(everything).not.toContain(token);
    expect(everything).not.toContain(OWNER_PASSWORD);
  });

  it('bounds the lifetime: default 10 minutes, 1 to 15 minutes when asked, anything else is 400', async () => {
    const hub = await start();
    const dev = await vaultDevice(hub);
    const ttl = async (seconds: number | undefined) => {
      const res = await mintBody(hub, dev, { password: OWNER_PASSWORD, ...(seconds === undefined ? {} : { ttlSeconds: seconds }) });
      return res.status === 200 ? (Date.parse(res.json.expiresAt) - hub.clock.t) / 1000 : res.status;
    };
    expect(SAVESPHERE_VAULT_TOKEN_TTL_SECONDS).toEqual({ default: 600, min: 60, max: 900 });
    expect(await ttl(undefined)).toBe(600);
    expect(await ttl(60)).toBe(60);
    expect(await ttl(900)).toBe(900);
    expect(await ttl(901)).toBe(400);
    expect(await ttl(59)).toBe(400);
    expect(await ttl(1.5)).toBe(400);
  });

  it('refuses a missing password (400), a wrong password (403, counted and audited) and every credential but a device token', async () => {
    const hub = await start();
    const dev = await vaultDevice(hub);
    expect((await mintBody(hub, dev, {})).status).toBe(400);
    expect((await mintBody(hub, dev, { password: OWNER_PASSWORD, extra: 1 })).status).toBe(400);
    const wrong = await mintBody(hub, dev, { password: 'not the password' });
    expect([wrong.status, codeOf(wrong)]).toEqual([403, 'forbidden']);
    expect(wrong.raw.body).not.toContain('not the password');
    expect(tokenRows(hub)).toHaveLength(0);
    expect(auditRows(hub, 'savesphere.vault-token-%').map((e) => [e.event, e.outcome, JSON.parse(e.detail_json).reason])).toEqual([['savesphere.vault-token-denied', 'denied', 'wrong-password']]);
    expect(hub.hub.hub.db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event = 'auth.failure' AND actor_kind = 'device'").get()).toEqual({ n: 1 });

    expect((await hub.call('POST', `${V}/token`, { noOrigin: true, body: { password: OWNER_PASSWORD } })).status).toBe(401);
    expect((await asOwner(hub, 'POST', `${V}/token`, { password: OWNER_PASSWORD })).status).toBe(403);
    const { token } = await mintVaultToken(hub, dev);
    expect((await asBearer(hub, token, 'POST', `${V}/token`, { password: OWNER_PASSWORD })).status).toBe(403);
    expect((await asBearer(hub, `dit_${'A'.repeat(43)}`, 'POST', `${V}/token`, { password: OWNER_PASSWORD })).status).toBe(401);
    expect(tokenRows(hub)).toHaveLength(1);
  });

  it('shares the owner login lockout: five wrong passwords are free, the next locks the phone AND the owner out with 423, and it clears with time', async () => {
    const hub = await start();
    const dev = await vaultDevice(hub);
    for (let i = 0; i < 6; i += 1) expect((await mintBody(hub, dev, { password: `wrong ${i}` })).status).toBe(403);
    const locked = await mintBody(hub, dev, { password: OWNER_PASSWORD });
    expect([locked.status, codeOf(locked)]).toEqual([423, 'locked']);
    expect(Number(locked.raw.headers['retry-after'])).toBeGreaterThan(0);
    expect(tokenRows(hub)).toHaveLength(0);
    // The same counters as the owner sign-in: the right password is refused there too while the lockout runs.
    expect((await hub.call('POST', '/auth/sign-in', { body: { password: OWNER_PASSWORD } })).status).toBe(423);
    // Audited: the wrong passwords, and the lockout at most once a minute per device.
    await mintBody(hub, dev, { password: OWNER_PASSWORD });
    const denied = auditRows(hub, 'savesphere.vault-token-denied').map((e) => JSON.parse(e.detail_json).reason as string);
    expect(denied.filter((r) => r === 'wrong-password')).toHaveLength(6);
    expect(denied.filter((r) => r === 'locked-out')).toHaveLength(1);
    // The sixth failure's lockout is two seconds (1 s doubling after five free failures).
    hub.clock.t += 3000;
    expect((await mintBody(hub, dev, { password: OWNER_PASSWORD })).status).toBe(200);
  });

  it('answers 409 unavailable (and audits it) on a Hub without a vault service', async () => {
    const hub = await startUploadHub({});
    open.push(hub);
    const dev = await vaultDevice(hub);
    const res = await mintBody(hub, dev, { password: OWNER_PASSWORD });
    expect([res.status, reasonOf(res)]).toEqual([409, 'unavailable']);
    expect(auditRows(hub, 'savesphere.vault-token-denied').map((e) => JSON.parse(e.detail_json).reason)).toEqual(['unavailable']);
  });
});

describe('what the vault token opens', () => {
  it('opens the vault routes it lists, and the audit rows name the device', async () => {
    const hub = await start();
    await created(hub);
    const dev = await vaultDevice(hub);
    await asOwner(hub, 'POST', `${V}/lock`, {});
    const { token } = await mintVaultToken(hub, dev);
    const t = (method: string, path: string, body?: unknown) => asBearer(hub, token, method, `${V}${path}`, body);

    expect((await t('GET', '/status')).json.state).toBe('locked');
    expect((await t('GET', '/items')).status).toBe(409);
    expect((await t('POST', '/unlock', {})).json.state).toBe('unlocked');
    const made = await t('POST', '/items', { type: 'credential', title: 'Phone item', fields: { password: 'phone-pw' } });
    expect(made.status, made.raw.body).toBe(201);
    const id = made.json.id as string;
    expect((await t('GET', `/items/${id}`)).json.fields.password).toBe('phone-pw');
    expect((await t('PATCH', `/items/${id}`, { title: 'Renamed' })).json.item.revision).toBe(2);
    expect((await t('GET', '/items')).json.items).toHaveLength(1);
    expect((await t('POST', '/search', { q: 'renamed' })).json.items).toHaveLength(1);
    expect((await t('GET', `/items/${id}/revisions`)).json.revisions).toHaveLength(1);
    expect((await t('GET', `/items/${id}/revisions/1`)).json.title).toBe('Phone item');
    expect((await t('POST', `/items/${id}/copy`, { field: 'password' })).json).toEqual({ value: 'phone-pw' });
    expect((await t('POST', `/items/${id}/trash`, {})).status).toBe(200);
    expect((await t('POST', `/items/${id}/restore`, {})).status).toBe(200);
    expect((await t('POST', '/lock', {})).json.wasUnlocked).toBe(true);

    const events = auditRows(hub, 'savesphere.vault-%');
    const unlocked = events.find((e) => e.event === 'savesphere.vault-unlocked' && e.actor_kind === 'device')!;
    expect(unlocked.actor_id).toBe(dev.id);
    const copied = events.find((e) => e.event === 'savesphere.vault-secret-copied')!;
    expect([copied.actor_kind, copied.actor_id]).toEqual(['device', dev.id]);
    expect(JSON.stringify(events)).not.toMatch(/phone-pw|Phone item/);
  });

  it('cannot create, recover, rotate or destroy, and is refused on every owner route, the purge routes and the device (replica) routes with 403', async () => {
    const hub = await start();
    await created(hub);
    const dev = await vaultDevice(hub);
    const { token } = await mintVaultToken(hub, dev);
    const ownerOnly: Array<[string, string, unknown?]> = [
      ['POST', `${V}/create`, {}], ['POST', `${V}/unlock-recovery`, { recoveryKey: 'x' }], ['POST', `${V}/rotate`, {}], ['POST', `${V}/destroy/preview`, {}], ['POST', `${V}/destroy`, { confirmToken: 'x' }],
    ];
    const elsewhere: Array<[string, string, unknown?]> = [
      ['GET', '/savesphere/items'], ['POST', '/savesphere/items', { type: 'note', title: 'T' }], ['GET', '/savesphere/feed'], ['GET', '/savesphere/trash'], ['POST', '/savesphere/purge/preview', {}],
      ['POST', '/savesphere/purge', { confirmToken: 'x'.repeat(43) }], ['POST', '/auth/step-up', { password: OWNER_PASSWORD }], ['GET', '/devices'], ['GET', '/sessions'], ['GET', '/audit'],
      ['POST', '/pairing-codes', {}], ['POST', '/savesphere/replica/enable', {}], ['GET', '/savesphere/replica/feed'], ['GET', '/savesphere/replica/budgets'], ['GET', '/sync/summary'], ['POST', '/auth/owner/bearer', { password: OWNER_PASSWORD }],
    ];
    for (const [method, route, body] of [...ownerOnly, ...elsewhere]) {
      const res = await asBearer(hub, token, method, route, body);
      expect(res.status, `${method} ${route} ${res.raw.body.slice(0, 100)}`).toBe(403);
    }
    // Nothing happened to the vault, and the purge routes never ran.
    expect((await asOwner(hub, 'GET', `${V}/status`)).json).toMatchObject({ state: 'unlocked', version: 1 });
    expect(auditRows(hub, 'savesphere.item-purged')).toHaveLength(0);
  });

  it('is refused by the document socket (401) and an unknown or malformed dvt_ token is 401 on the vault routes', async () => {
    const hub = await start();
    const dev = await vaultDevice(hub);
    const { token } = await mintVaultToken(hub, dev);
    const status = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`wss://127.0.0.1:${hub.hub.port}/api/v1/savesphere/doc`, { ca: hub.hub.tls.certPem, headers: { authorization: `Bearer ${token}` } });
      ws.on('unexpected-response', (_req, res) => { res.resume(); resolve(res.statusCode ?? 0); });
      ws.on('open', () => { ws.close(); reject(new Error('the upgrade was accepted')); });
      ws.on('error', () => { /* unexpected-response also fires */ });
    });
    expect(status).toBe(401);
    for (const bad of [`${VAULT_TOKEN_PREFIX}${'A'.repeat(43)}`, `${VAULT_TOKEN_PREFIX}short`, `${VAULT_TOKEN_PREFIX}`]) {
      expect((await asBearer(hub, bad, 'GET', `${V}/status`)).status, bad).toBe(401);
    }
    // A cookie and a vault token together are one credential too many.
    expect((await hub.call('GET', `${V}/status`, { bearer: token, cookie: hub.owner.cookie, noOrigin: true })).status).toBe(400);
  });

  it('counts minting as the unlock step-up: it unlocks in the first five minutes only, then the app mints again', async () => {
    const hub = await start();
    await created(hub);
    const dev = await vaultDevice(hub);
    await asOwner(hub, 'POST', `${V}/lock`, {});
    const { token } = await mintVaultToken(hub, dev, 900);
    hub.clock.t += STEP_UP_WINDOW_MS + 1000;
    const late = await asBearer(hub, token, 'POST', `${V}/unlock`, {});
    expect([late.status, codeOf(late), reasonOf(late)]).toEqual([403, 'step-up-required', 'step-up-required']);
    expect((await asBearer(hub, token, 'GET', `${V}/status`)).status).toBe(200);
    const again = await mintVaultToken(hub, dev, 900);
    expect((await asBearer(hub, again.token, 'POST', `${V}/unlock`, {})).status).toBe(200);
  });
});

describe('the end of a vault token', () => {
  it('dies at its expiry, and a new mint revokes the device’s earlier token', async () => {
    const hub = await start();
    const dev = await vaultDevice(hub);
    const first = await mintVaultToken(hub, dev, 60);
    expect((await asBearer(hub, first.token, 'GET', `${V}/status`)).status).toBe(200);
    hub.clock.t += 61_000;
    expect((await asBearer(hub, first.token, 'GET', `${V}/status`)).status).toBe(401);
    const second = await mintVaultToken(hub, dev);
    const third = await mintVaultToken(hub, dev);
    expect((await asBearer(hub, second.token, 'GET', `${V}/status`)).status).toBe(401);
    expect((await asBearer(hub, third.token, 'GET', `${V}/status`)).status).toBe(200);
    expect(tokenRows(hub).filter((r) => r.revoked_at === null)).toHaveLength(1);
  });

  it('dies with its device (revoke and unenroll) but not with another device', async () => {
    const hub = await start();
    const a = await vaultDevice(hub);
    const b = await vaultDevice(hub);
    const c = await vaultDevice(hub);
    const ta = (await mintVaultToken(hub, a)).token;
    const tb = (await mintVaultToken(hub, b)).token;
    const tc = (await mintVaultToken(hub, c)).token;
    deactivateDevice(hub.hub.hub.db, a.id, 'revoked', hub.clock.t);
    deactivateDevice(hub.hub.hub.db, b.id, 'unenrolled', hub.clock.t);
    expect((await asBearer(hub, ta, 'GET', `${V}/status`)).status).toBe(401);
    expect((await asBearer(hub, tb, 'GET', `${V}/status`)).status).toBe(401);
    expect((await asBearer(hub, tc, 'GET', `${V}/status`)).status).toBe(200);
  });

  it('dies when the owner password changes', async () => {
    const hub = await start();
    const dev = await vaultDevice(hub);
    const { token } = await mintVaultToken(hub, dev);
    expect((await asBearer(hub, token, 'GET', `${V}/status`)).status).toBe(200);
    const changed = await asOwner(hub, 'POST', '/owner/password', { currentPassword: OWNER_PASSWORD, newPassword: 'another very long password' });
    expect(changed.status, changed.raw.body).toBe(200);
    expect((await asBearer(hub, token, 'GET', `${V}/status`)).status).toBe(401);
    // And the old password no longer mints.
    expect((await mintBody(hub, dev, { password: OWNER_PASSWORD })).status).toBe(403);
    expect((await mintBody(hub, dev, { password: 'another very long password' })).status).toBe(200);
  });
});

describe('the typed client over a bearer transport', () => {
  it('mints, unlocks, works and surfaces the closed failures', async () => {
    const hub = await start();
    await created(hub);
    await asOwner(hub, 'POST', `${V}/lock`, {});
    const dev = await vaultDevice(hub);
    const client = bearerClient(hub);
    await expect(client.saveSphereVaultMintToken(dev.token, 'wrong password')).rejects.toMatchObject({ status: 403 });
    const minted = await client.saveSphereVaultMintToken(dev.token, OWNER_PASSWORD, { ttlSeconds: 300 });
    expect(minted.scope).toBe('vault');
    const t = minted.token;
    expect((await client.saveSphereVaultStatus(t)).state).toBe('locked');
    await expect(client.saveSphereVaultListItems(t)).rejects.toMatchObject({ status: 409, reason: 'vault-locked' });
    expect((await client.saveSphereVaultUnlock(t)).state).toBe('unlocked');
    const item = await client.saveSphereVaultCreateItem(t, { type: 'id-record', title: 'Passport', fields: { number: 'X123', holder: 'Ada' } });
    expect(await client.saveSphereVaultCopyField(t, item.id, 'number')).toEqual({ value: 'X123' });
    expect((await client.saveSphereVaultSearch(t, 'ada')).items.map((i) => i.id)).toEqual([item.id]);
    expect((await client.saveSphereVaultSearch(t, 'x123')).items).toEqual([]);
    expect((await client.saveSphereVaultLock(t)).wasUnlocked).toBe(true);
    await expect(client.saveSphereVaultCreate(t)).rejects.toMatchObject({ status: 403 });
    await expect(client.saveSphereVaultRotate(t)).rejects.toBeInstanceOf(HubApiError);
    // A device token alone is not a vault credential.
    await expect(client.saveSphereVaultStatus(dev.token)).rejects.toMatchObject({ status: 403 });
  });
});
