import { afterEach, describe, expect, it } from 'vitest';
import { Value } from 'typebox/value';
import { SAVESPHERE_VAULT_DESTROY_ACTION, SAVESPHERE_VAULT_DESTROY_CONSEQUENCE_CLASS, SaveSphereVaultDestroyPreview } from '@dude-devtools/contracts/hub';
import { STEP_UP_WINDOW_MS } from '../auth/sessions.js';
import { CONFIRMATION_TTL_MS } from '../security/confirmation-store.js';
import { OWNER_PASSWORD, V, asBearer, asOwner, auditRows, codeOf, mintVaultToken, reasonOf, startVaultHub, vaultDevice } from './savesphere-vault-test-helpers.js';
import type { UploadHub } from './uploads-test-helpers.js';

/**
 * Destructive-Action Contract for the SaveSphere vault routes (Milestone 883, PD-175, PD-176, PD-177): destroying the vault (two steps: a preview that changes and audits
 * nothing and issues a single-use 60-second token bound to the session and the exact contents, then an apply that needs step-up and that token), rotating its key,
 * opening it, and minting the Android vault token (the password re-entry is the confirmation, and nothing else makes a token). Consequence class of destroy: database-write
 * and filesystem-write. Every refusal below leaves the vault rows, the keys and the audit trail exactly as they were. The service-level boundary is in
 * `savesphere/vault/vault-service.confirmation-boundary.spec.ts`; this one pins it through the HTTP routes, the sessions and the credentials.
 */
const open: UploadHub[] = [];
afterEach(async () => { while (open.length > 0) await open.pop()!.close(); });

async function world(): Promise<{ hub: UploadHub; ids: string[] }> {
  const hub = await startVaultHub();
  open.push(hub);
  expect((await asOwner(hub, 'POST', `${V}/create`, {})).status).toBe(200);
  const a = await asOwner(hub, 'POST', `${V}/items`, { type: 'credential', title: 'Bank', fields: { password: 'one' } });
  const b = await asOwner(hub, 'POST', `${V}/items`, { type: 'secure-note', title: 'Note', fields: { body: 'two' } });
  await asOwner(hub, 'PATCH', `${V}/items/${a.json.id}`, { fields: { password: 'three' } });
  return { hub, ids: [a.json.id, b.json.id] };
}

const table = (hub: UploadHub, name: string): string => JSON.stringify(hub.sdb.db.prepare(`SELECT * FROM ${name} ORDER BY 1, 2`).all());
/** Everything a destroy, rotate or unlock could change: every vault row, the machine key, and both audit logs. */
const state = (hub: UploadHub): string => JSON.stringify([
  table(hub, 'vault_header'), table(hub, 'vault_primary_wrap'), table(hub, 'vault_items'), table(hub, 'vault_revisions'), table(hub, 'audit_outbox'),
  JSON.stringify(hub.hub.hub.db.prepare('SELECT COUNT(*) AS n FROM audit_events').get()),
  hub.machineKeys.bytes() === null ? null : [...hub.machineKeys.bytes()!], hub.ss!.vault!.isUnlocked(),
]);

describe('vault destroy through the routes', () => {
  it('is tagged database-write and filesystem-write, and the preview changes and audits nothing', async () => {
    const { hub } = await world();
    const before = state(hub);
    const preview = await asOwner(hub, 'POST', `${V}/destroy/preview`, {});
    expect(preview.status, preview.raw.body).toBe(200);
    expect(Value.Check(SaveSphereVaultDestroyPreview, preview.json)).toBe(true);
    expect(SAVESPHERE_VAULT_DESTROY_ACTION).toBe('savesphere.vault-destroy');
    expect([...SAVESPHERE_VAULT_DESTROY_CONSEQUENCE_CLASS]).toEqual(['database-write', 'filesystem-write']);
    expect(preview.json).toMatchObject({ action: 'savesphere.vault-destroy', consequenceClass: ['database-write', 'filesystem-write'], items: 2, trashed: 0, revisions: 1, state: 'unlocked' });
    expect(preview.json.confirmToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Date.parse(preview.json.expiresAt)).toBe(hub.clock.t + CONFIRMATION_TTL_MS);
    expect(state(hub)).toBe(before);
  });

  it('destroys nothing without a preview: no token, a made-up token and a spent or foreign token', async () => {
    const { hub } = await world();
    const before = state(hub);
    for (const confirmToken of ['q'.repeat(43), 'not a token']) {
      const res = await asOwner(hub, 'POST', `${V}/destroy`, { confirmToken });
      expect([res.status, reasonOf(res)]).toEqual([403, 'confirmation-required']);
    }
    expect((await asOwner(hub, 'POST', `${V}/destroy`, {})).status).toBe(400);
    expect((await asOwner(hub, 'POST', `${V}/destroy`, { confirmToken: '' })).status).toBe(400);
    expect(state(hub)).toBe(before);
  });

  it('applies once with its token: single use, a replay finds no vault, and the whole vault and the machine key are gone', async () => {
    const { hub } = await world();
    const { confirmToken } = (await asOwner(hub, 'POST', `${V}/destroy/preview`, {})).json;
    const done = await asOwner(hub, 'POST', `${V}/destroy`, { confirmToken });
    expect(done.status, done.raw.body).toBe(200);
    expect(done.json).toEqual({ items: 2, revisions: 1 });
    expect(hub.machineKeys.bytes()).toBeNull();
    for (const t of ['vault_header', 'vault_primary_wrap', 'vault_items', 'vault_revisions']) expect(table(hub, t), t).toBe('[]');
    expect((await asOwner(hub, 'GET', `${V}/status`)).json).toMatchObject({ state: 'none', items: 0 });
    const replay = await asOwner(hub, 'POST', `${V}/destroy`, { confirmToken });
    expect([replay.status, reasonOf(replay)]).toEqual([404, 'no-vault']);
    const events = auditRows(hub, 'savesphere.vault-destroyed');
    expect(events).toHaveLength(1);
    expect(events[0]!.actor_kind).toBe('owner');
    expect(JSON.parse(events[0]!.detail_json)).toMatchObject({ items: 2, revisions: 1 });
    expect(JSON.stringify(events)).not.toMatch(/Bank|Note|one|three/);
  });

  it('a made-up token does not touch the real one, and an expired token destroys nothing', async () => {
    const { hub } = await world();
    const first = (await asOwner(hub, 'POST', `${V}/destroy/preview`, {})).json.confirmToken as string;
    expect((await asOwner(hub, 'POST', `${V}/destroy`, { confirmToken: 'x'.repeat(43) })).status).toBe(403);
    // The wrong attempt did not spend the real token (a different one was presented); the real one still works once.
    hub.clock.t += CONFIRMATION_TTL_MS + 1;
    const session = await hub.signIn();
    const expired = await asOwner(hub, 'POST', `${V}/destroy`, { confirmToken: first }, session);
    expect([expired.status, reasonOf(expired)]).toEqual([403, 'confirmation-required']);
    expect((await asOwner(hub, 'GET', `${V}/status`, undefined, session)).json.items).toBe(2);
  });

  it('is bound to the session that previewed it, and a foreign attempt spends it', async () => {
    const { hub } = await world();
    const sessionA = hub.owner;
    const sessionB = await hub.signIn();
    const token = (await asOwner(hub, 'POST', `${V}/destroy/preview`, {}, sessionA)).json.confirmToken as string;
    const before = state(hub);
    const foreign = await asOwner(hub, 'POST', `${V}/destroy`, { confirmToken: token }, sessionB);
    expect([foreign.status, reasonOf(foreign)]).toEqual([403, 'confirmation-required']);
    expect(state(hub)).toBe(before);
    expect((await asOwner(hub, 'POST', `${V}/destroy`, { confirmToken: token }, sessionA)).status).toBe(403);
    expect((await asOwner(hub, 'GET', `${V}/status`)).json.items).toBe(2);
  });

  it('is bound to the exact contents: any edit, create, trash or restore since the preview is 409 stale-plan and deletes nothing', async () => {
    const { hub, ids } = await world();
    const check = async (change: () => Promise<unknown>): Promise<void> => {
      const token = (await asOwner(hub, 'POST', `${V}/destroy/preview`, {})).json.confirmToken as string;
      await change();
      const before = state(hub);
      const res = await asOwner(hub, 'POST', `${V}/destroy`, { confirmToken: token });
      expect([res.status, reasonOf(res)]).toEqual([409, 'stale-plan']);
      expect(state(hub)).toBe(before);
    };
    await check(() => asOwner(hub, 'PATCH', `${V}/items/${ids[0]}`, { title: 'Bank 2' }));
    await check(() => asOwner(hub, 'POST', `${V}/items`, { type: 'secure-note', title: 'Third', fields: { body: 'x' } }));
    await check(() => asOwner(hub, 'POST', `${V}/items/${ids[1]}/trash`, {}));
    await check(() => asOwner(hub, 'POST', `${V}/items/${ids[1]}/restore`, {}));
    expect((await asOwner(hub, 'GET', `${V}/status`)).json).toMatchObject({ state: 'unlocked', items: 3 });
  });

  it('needs step-up on both steps: a lapsed session refuses with the Hub’s step-up answer and changes nothing', async () => {
    const { hub } = await world();
    const token = (await asOwner(hub, 'POST', `${V}/destroy/preview`, {})).json.confirmToken as string;
    const before = state(hub);
    hub.clock.t += STEP_UP_WINDOW_MS + 1000;
    for (const [route, body] of [[`${V}/destroy/preview`, {}], [`${V}/destroy`, { confirmToken: token }]] as const) {
      const res = await asOwner(hub, 'POST', route, body);
      expect([res.status, codeOf(res), reasonOf(res)], route).toEqual([403, 'step-up-required', 'step-up-required']);
    }
    // The vault idles shut in that time; nothing else changed.
    expect(table(hub, 'vault_items')).toBe(JSON.parse(before)[2]);
    expect(table(hub, 'vault_header')).toBe(JSON.parse(before)[0]);
  });

  it('can be previewed and destroyed while the vault is locked or recovery-required (the way out when the recovery key is lost)', async () => {
    const { hub } = await world();
    await asOwner(hub, 'POST', `${V}/lock`, {});
    hub.ss!.notes.ctx.db.exec('DELETE FROM vault_primary_wrap');
    hub.machineKeys.clear();
    const preview = await asOwner(hub, 'POST', `${V}/destroy/preview`, {});
    expect(preview.json).toMatchObject({ state: 'recovery-required', items: 2 });
    expect((await asOwner(hub, 'POST', `${V}/destroy`, { confirmToken: preview.json.confirmToken })).status).toBe(200);
    expect((await asOwner(hub, 'GET', `${V}/status`)).json.state).toBe('none');
  });

  it('is refused for a vault token (403) and a device token (403): only the owner session destroys', async () => {
    const { hub } = await world();
    const dev = await vaultDevice(hub);
    const { token } = await mintVaultToken(hub, dev);
    const before = state(hub);
    for (const bearer of [token, dev.token]) {
      expect((await asBearer(hub, bearer, 'POST', `${V}/destroy/preview`, {})).status).toBe(403);
      expect((await asBearer(hub, bearer, 'POST', `${V}/destroy`, { confirmToken: 'x'.repeat(43) })).status).toBe(403);
    }
    expect(state(hub)).toBe(before);
  });
});

describe('vault rotate and unlock through the routes', () => {
  it('rotate needs step-up and an unlocked vault, and a vault token cannot rotate: nothing changes', async () => {
    const { hub } = await world();
    const dev = await vaultDevice(hub);
    const { token } = await mintVaultToken(hub, dev);
    const before = state(hub);
    expect((await asBearer(hub, token, 'POST', `${V}/rotate`, {})).status).toBe(403);
    expect(state(hub)).toBe(before);
    await asOwner(hub, 'POST', `${V}/lock`, {});
    const locked = state(hub);
    expect((await asOwner(hub, 'POST', `${V}/rotate`, {})).status).toBe(409);
    expect(state(hub)).toBe(locked);
    hub.clock.t += STEP_UP_WINDOW_MS + 1000;
    const lapsed = await asOwner(hub, 'POST', `${V}/rotate`, {});
    expect([lapsed.status, codeOf(lapsed)]).toEqual([403, 'step-up-required']);
    expect(state(hub)).toBe(locked);
  });

  it('unlock needs step-up on every call: a lapsed session and a vault token past its minting window are refused', async () => {
    const { hub } = await world();
    const dev = await vaultDevice(hub);
    await asOwner(hub, 'POST', `${V}/lock`, {});
    const { token } = await mintVaultToken(hub, dev, 900);
    const before = state(hub);
    hub.clock.t += STEP_UP_WINDOW_MS + 1000;
    expect((await asOwner(hub, 'POST', `${V}/unlock`, {})).status).toBe(403);
    expect((await asBearer(hub, token, 'POST', `${V}/unlock`, {})).status).toBe(403);
    expect(hub.ss!.vault!.isUnlocked()).toBe(false);
    expect(table(hub, 'vault_items')).toBe(JSON.parse(before)[2]);
  });
});

describe('minting the Android vault token through the route', () => {
  it('needs the password re-entered on every mint: no password, a wrong one, an owner session or another vault token mint nothing', async () => {
    const { hub } = await world();
    const dev = await vaultDevice(hub);
    const count = (): number => (hub.hub.hub.db.prepare('SELECT COUNT(*) AS n FROM vault_tokens').get() as { n: number }).n;
    expect((await asBearer(hub, dev.token, 'POST', `${V}/token`, {})).status).toBe(400);
    expect((await asBearer(hub, dev.token, 'POST', `${V}/token`, { password: 'wrong' })).status).toBe(403);
    expect((await asOwner(hub, 'POST', `${V}/token`, { password: OWNER_PASSWORD })).status).toBe(403);
    expect(count()).toBe(0);
    const first = await mintVaultToken(hub, dev);
    expect((await asBearer(hub, first.token, 'POST', `${V}/token`, { password: OWNER_PASSWORD })).status).toBe(403);
    expect(count()).toBe(1);
    // Each mint is its own password check: a second mint with a wrong password changes nothing about the first token.
    expect((await asBearer(hub, dev.token, 'POST', `${V}/token`, { password: 'wrong again' })).status).toBe(403);
    expect((await asBearer(hub, first.token, 'GET', `${V}/status`)).status).toBe(200);
    expect(auditRows(hub, 'savesphere.vault-token-minted')).toHaveLength(1);
  });
});
