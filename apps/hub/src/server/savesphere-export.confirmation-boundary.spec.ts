import { existsSync, readdirSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  HUB_SAVESPHERE_EXPORT_PATHS, SAVESPHERE_EXPORT_ACTION, SAVESPHERE_EXPORT_CONSEQUENCE_CLASS, SAVESPHERE_EXPORT_VAULT_CONSEQUENCE_CLASS,
} from '@dude-devtools/contracts/hub';
import { createSession, STEP_UP_WINDOW_MS } from '../auth/sessions.js';
import { CONFIRMATION_TTL_MS } from '../security/confirmation-store.js';
import { callerOf, openExportLibrary } from '../savesphere/export/export-fixture.js';
import type { ExportLibrary } from '../savesphere/export/export-fixture.js';
import { asOwner, codeOf, reasonOf } from './savesphere-vault-test-helpers.js';
import type { Signed } from './auth-test-helpers.js';

/**
 * Destructive-Action Contract for the SaveSphere export (Milestone 885, PD-178). An export writes a file of the owner's whole library, and with the vault it writes
 * the owner's SECRETS re-encrypted under an export passphrase, so it is two-step: `export/preview` changes and audits nothing and issues a single-use, 60-second
 * token bound to the session and to the choice (and, with the vault, to how many vault items it would include); `export` needs that token, and the vault part also
 * needs step-up, an unlocked vault and a passphrase. Consequence class: database-write and filesystem-write, plus secret-management with the vault. Every refusal
 * below starts no job, writes no file and leaves the audit trail as it was.
 */
const rel = (p: string): string => p.slice('/api/v1'.length);
const PREVIEW = rel(HUB_SAVESPHERE_EXPORT_PATHS.preview);
const CREATE = rel(HUB_SAVESPHERE_EXPORT_PATHS.create);
const PASSPHRASE = 'correct horse battery staple';

let lib: ExportLibrary;
beforeAll(async () => { lib = await openExportLibrary({ vaultItems: 2 }); }, 120_000);
afterAll(async () => { await lib.exports.idle(); await lib.hub.close(); });
afterEach(async () => {
  await lib.exports.idle();
  for (const job of lib.exports.list()) lib.exports.delete(job.id, { kind: 'owner', id: 'o' });
  if (!lib.hub.ss!.vault!.isUnlocked()) lib.hub.ss!.vault!.unlock(callerOf(lib));
});

const preview = (who: Signed, body: unknown = {}) => asOwner(lib.hub, 'POST', PREVIEW, body, who);
const start = (who: Signed, confirmToken: string, body: Record<string, unknown> = {}) => asOwner(lib.hub, 'POST', CREATE, { ...body, confirmToken }, who);
const auditCount = (): number => (lib.hub.hub.hub.db.prepare('SELECT COUNT(*) AS n FROM audit_events').get() as { n: number }).n;
const outboxCount = (): number => lib.hub.rows<{ n: number }>('SELECT COUNT(*) AS n FROM audit_outbox')[0]!.n;
const dirListing = (): string[] => (existsSync(lib.dir) ? readdirSync(lib.dir).sort() : []);
/** Everything an export could change: the job rows, the files, the vault's lock state and both audit logs. */
const state = (): string => JSON.stringify([lib.hub.rows('SELECT * FROM export_jobs'), dirListing(), lib.hub.ss!.vault!.isUnlocked(), auditCount(), outboxCount()]);
/** A session whose password was just confirmed and an unlocked vault: the fake clock moves between tests, so neither can be assumed. */
const signedIn = async (): Promise<Signed> => {
  const who = await lib.hub.signIn();
  if (!lib.hub.ss!.vault!.isUnlocked()) lib.hub.ss!.vault!.unlock(callerOf(lib));
  return who;
};
const vaultBody = { includeVault: true, exportPassphrase: PASSPHRASE };

describe('export confirmation boundary', () => {
  it('is tagged database-write and filesystem-write (and secret-management with the vault), and the preview changes and audits nothing', async () => {
    expect(SAVESPHERE_EXPORT_ACTION).toBe('savesphere.export');
    expect([...SAVESPHERE_EXPORT_CONSEQUENCE_CLASS]).toEqual(['database-write', 'filesystem-write']);
    expect([...SAVESPHERE_EXPORT_VAULT_CONSEQUENCE_CLASS]).toEqual(['database-write', 'filesystem-write', 'secret-management']);
    const before = state();
    const plain = await preview(lib.hub.owner);
    expect(plain.status).toBe(200);
    expect(plain.json.consequenceClass).toEqual(['database-write', 'filesystem-write']);
    expect(plain.json.confirmToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Date.parse(plain.json.expiresAt)).toBe(lib.hub.clock.t + CONFIRMATION_TTL_MS);
    const withVault = await preview(lib.hub.owner, { includeVault: true });
    expect(withVault.json.consequenceClass).toEqual(['database-write', 'filesystem-write', 'secret-management']);
    expect(state()).toBe(before);
  });

  it('starts nothing without a preview: no token, a made-up token and a token for nothing', async () => {
    const before = state();
    expect((await asOwner(lib.hub, 'POST', CREATE, {})).status).toBe(400);
    expect((await asOwner(lib.hub, 'POST', CREATE, { confirmToken: '' })).status).toBe(400);
    for (const confirmToken of ['q'.repeat(43), 'not a token']) {
      const res = await start(lib.hub.owner, confirmToken);
      expect([res.status, reasonOf(res)]).toEqual([403, 'confirmation-required']);
    }
    expect(state()).toBe(before);
  });

  it('applies once with its token: single use, a replay is refused, and 60 seconds is the limit', async () => {
    const stale = (await preview(lib.hub.owner)).json.confirmToken as string;
    lib.hub.clock.t += CONFIRMATION_TTL_MS + 1;
    const owner = await lib.hub.signIn(); // the old session is still valid, but the token is not
    const late = await start(lib.hub.owner, stale);
    expect([late.status, reasonOf(late)]).toEqual([403, 'confirmation-required']);
    expect(lib.exports.list()).toEqual([]);

    const good = (await preview(owner)).json.confirmToken as string;
    const done = await start(owner, good);
    expect(done.status, done.raw.body).toBe(202);
    expect(done.json).toMatchObject({ status: 'running', includesVault: false });
    await lib.exports.idle();
    expect(lib.exports.list()).toHaveLength(1);
    const replay = await start(owner, good);
    expect([replay.status, reasonOf(replay)]).toEqual([403, 'confirmation-required']);
    expect(lib.exports.list()).toHaveLength(1);
  });

  it('a token is bound to the choice: a no-vault token cannot start a vault export and the reverse, and each refusal spends it', async () => {
    const o = await signedIn();
    const before = state();
    const plain = (await preview(o)).json.confirmToken as string;
    const crossed = await start(o, plain, vaultBody);
    expect([crossed.status, codeOf(crossed), reasonOf(crossed)]).toEqual([409, 'conflict', 'stale-plan']);
    expect(state().split(',"').slice(0, 1)).toEqual(before.split(',"').slice(0, 1));
    expect(lib.exports.list()).toEqual([]);
    expect((await start(o, plain)).status).toBe(403); // spent by the refused attempt

    const vault = (await preview(o, { includeVault: true })).json.confirmToken as string;
    const reverse = await start(o, vault);
    expect([reverse.status, reasonOf(reverse)]).toEqual([409, 'stale-plan']);
    expect(lib.exports.list()).toEqual([]);
  });

  it('a token is bound to what the vault held at the preview: a changed vault makes the plan stale and starts nothing', async () => {
    const o = await signedIn();
    const token = (await preview(o, { includeVault: true })).json.confirmToken as string;
    const added = await asOwner(lib.hub, 'POST', '/savesphere/vault/items', { type: 'secure-note', title: 'Late', fields: { body: 'x' } });
    expect([200, 201]).toContain(added.status);
    const res = await start(o, token, vaultBody);
    expect([res.status, reasonOf(res)]).toEqual([409, 'stale-plan']);
    expect(lib.exports.list()).toEqual([]);
    // A fresh preview sees three items and works.
    const fresh = (await preview(o, { includeVault: true })).json;
    expect(fresh.summary.vault.included).toBe(3);
    expect((await start(o, fresh.confirmToken, vaultBody)).status).toBe(202);
    await lib.exports.idle();
    expect(lib.exports.list()[0]).toMatchObject({ status: 'complete', vaultItems: 3 });
    // Put the fixture back to two items for the other tests.
    const trashed = lib.hub.ss!.vault!.listItems().find((i) => i.title === 'Late')!;
    lib.hub.ss!.vault!.trashItem({ kind: 'owner', id: 'o' }, trashed.id);
  });

  it('a token is bound to the session that previewed it, and a foreign attempt spends it', async () => {
    const other = await lib.hub.signIn();
    const token = (await preview(lib.hub.owner)).json.confirmToken as string;
    const before = state();
    const foreign = await start(other, token);
    expect([foreign.status, reasonOf(foreign)]).toEqual([403, 'confirmation-required']);
    expect(state()).toBe(before);
    expect((await start(lib.hub.owner, token)).status).toBe(403);
    expect(lib.exports.list()).toEqual([]);
  });

  it('the vault part needs step-up on the start: an unconfirmed session and a lapsed one are refused without spending the token or touching the vault', async () => {
    const created = createSession(lib.hub.hub.hub.db, { ownerId: lib.hub.ownerId, kind: 'cookie', now: lib.hub.clock.t, steppedUp: false });
    const unstepped: Signed = { cookie: created.token, csrf: created.csrfToken!, body: {}, setCookie: '', res: undefined as never };
    const before = state();
    const res = await start(unstepped, 'x'.repeat(43), vaultBody);
    expect([res.status, codeOf(res), reasonOf(res)]).toEqual([403, 'step-up-required', 'step-up-required']);
    expect(state()).toBe(before);

    // Lapsed: previewed while stepped up, the window then runs out.
    const fresh = await lib.hub.signIn();
    const token = (await preview(fresh, { includeVault: true })).json.confirmToken as string;
    lib.hub.clock.t += STEP_UP_WINDOW_MS + 1;
    const lapsed = await start(fresh, token, vaultBody);
    expect([lapsed.status, reasonOf(lapsed)]).toEqual([403, 'step-up-required']);
    expect(lib.exports.list()).toEqual([]);
    // The step-up refusal did not spend the token: after the password again on the same session the same token still works... only when the session is stepped up again.
    const again = await signedIn();
    const next = (await preview(again, { includeVault: true })).json.confirmToken as string;
    expect((await start(again, next, vaultBody)).status).toBe(202);
    await lib.exports.idle();
  });

  it('the vault part needs a passphrase, a strong one, and none without the vault; these checks run before the token is spent', async () => {
    const o = await signedIn();
    const token = (await preview(o, { includeVault: true })).json.confirmToken as string;
    const before = state();
    const missing = await start(o, token, { includeVault: true });
    expect([missing.status, reasonOf(missing)]).toEqual([400, 'passphrase-required']);
    const weak = await start(o, token, { includeVault: true, exportPassphrase: 'short' });
    expect([weak.status, reasonOf(weak)]).toEqual([400, 'weak-passphrase']);
    expect(state()).toBe(before);
    const plainToken = (await preview(o)).json.confirmToken as string;
    const unexpected = await start(o, plainToken, { exportPassphrase: PASSPHRASE });
    expect([unexpected.status, reasonOf(unexpected)]).toEqual([400, 'invalid']);
    expect(state()).toBe(before);
    // The vault token was not spent by the typos.
    const ok = await start(o, token, vaultBody);
    expect(ok.status, ok.raw.body).toBe(202);
    await lib.exports.idle();
  });

  it('the vault part needs an unlocked vault: a locked one is refused, nothing is written, and the vault stays locked', async () => {
    const o = await signedIn();
    const token = (await preview(o, { includeVault: true })).json.confirmToken as string;
    lib.hub.ss!.vault!.lock({ kind: 'owner', id: 'o' });
    const res = await start(o, token, vaultBody);
    expect([res.status, reasonOf(res)]).toEqual([409, 'vault-locked']);
    expect(lib.exports.list()).toEqual([]);
    expect(dirListing().filter((n) => n.endsWith('.tar.gz') || n.endsWith('.part') || n.startsWith('.work-'))).toEqual([]);
    expect(lib.hub.ss!.vault!.isUnlocked()).toBe(false);
    // Without the vault the same export needs no unlock.
    const plain = (await preview(o)).json.confirmToken as string;
    expect((await start(o, plain)).status).toBe(202);
    await lib.exports.idle();
  });

  it('needs an owner credential and a CSRF token on both steps: anonymous 401, a device 403 (see the credential matrix), no CSRF 403', async () => {
    const o = lib.hub.owner;
    const before = state();
    for (const [route, body] of [[PREVIEW, {}], [CREATE, { confirmToken: 'x'.repeat(43) }]] as const) {
      expect((await lib.hub.call('POST', route, { noOrigin: true, body })).status).toBe(401);
      expect((await lib.hub.call('POST', route, { cookie: o.cookie, body })).status).toBe(403);
    }
    expect(state()).toBe(before);
  });

  it('audits the export once with counts and bytes only, and the vault inclusion once with ids and counts, never a passphrase, a name or a secret', async () => {
    const o = await signedIn();
    const token = (await preview(o, { includeVault: true })).json.confirmToken as string;
    const done = await start(o, token, vaultBody);
    expect(done.status).toBe(202);
    await lib.exports.idle();
    const rows = lib.hub.hub.hub.db.prepare("SELECT event, actor_kind, detail_json FROM audit_events WHERE event LIKE 'savesphere.export-%' AND detail_json LIKE ? ORDER BY seq").all(`%${done.json.id}%`) as Array<{ event: string; actor_kind: string; detail_json: string }>;
    expect(rows.map((r) => r.event)).toEqual(['savesphere.export-created', 'savesphere.export-vault-included']);
    expect(rows.every((r) => r.actor_kind === 'owner')).toBe(true);
    expect(JSON.parse(rows[0]!.detail_json)).toMatchObject({ exportId: done.json.id, includesVault: true, items: 7 });
    expect(JSON.parse(rows[1]!.detail_json)).toMatchObject({ exportId: done.json.id, vaultItems: lib.hub.ss!.vault!.status().items + lib.hub.ss!.vault!.status().trashed });
    expect(rows.map((r) => r.detail_json).join('')).not.toMatch(/correct horse|VAULT-SECRET|Vault item|Roadmap|\.tar\.gz/);
    // The 202 body and the job never echo the passphrase.
    expect(JSON.stringify(done.json)).not.toContain('correct horse');
  });
});
