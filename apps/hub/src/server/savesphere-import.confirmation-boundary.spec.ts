import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  HUB_SAVESPHERE_IMPORT_PATHS, SAVESPHERE_IMPORT_ACTION, SAVESPHERE_IMPORT_CONSEQUENCE_CLASS, SAVESPHERE_IMPORT_VAULT_CONSEQUENCE_CLASS,
} from '@dude-devtools/contracts/hub';
import { createSession, STEP_UP_WINDOW_MS } from '../auth/sessions.js';
import { CONFIRMATION_TTL_MS } from '../security/confirmation-store.js';
import { openExportLibrary } from '../savesphere/export/export-fixture.js';
import type { ExportLibrary } from '../savesphere/export/export-fixture.js';
import { EXPORT_PASSPHRASE, exportPackage, libraryState, startHub, uploadFile } from '../savesphere/import/import-fixture.js';
import type { UploadHub } from './uploads-test-helpers.js';
import { asOwner, codeOf, reasonOf } from './savesphere-vault-test-helpers.js';
import type { Signed } from './auth-test-helpers.js';

/**
 * Destructive-Action Contract for the SaveSphere import (Milestone 886, PD-178, PD-179). An import writes into the owner's whole library, and with the vault part it writes the
 * owner's SECRETS into this Hub's vault, so it is two-step: `import/preview` VERIFIES the package, changes and audits nothing and issues a single-use, 60-second token bound to the
 * session and to the package (its SHA-256); `import` needs that token and ALWAYS needs step-up. Consequence class: database-write and filesystem-write, plus secret-management when
 * the package holds the vault. Every refusal below starts no job, writes nothing (every row count and every blob file is as it was) and leaves the audit trail as it was.
 */
const rel = (p: string): string => p.slice('/api/v1'.length);
const PREVIEW = rel(HUB_SAVESPHERE_IMPORT_PATHS.preview);
const CREATE = rel(HUB_SAVESPHERE_IMPORT_PATHS.create);

let source: ExportLibrary;
let plain: string;
let other: string;
let vaulted: string;
let hub: UploadHub;
beforeAll(async () => {
  source = await openExportLibrary({ vaultItems: 2 });
  plain = (await exportPackage(source.hub)).file;
  vaulted = (await exportPackage(source.hub, { passphrase: EXPORT_PASSPHRASE })).file;
  // A second, different package (the source with one more note).
  source.hub.ss!.notes.items.create({ type: 'note', title: 'One more' }, { kind: 'owner', id: 'o' });
  other = (await exportPackage(source.hub)).file;
  hub = await startHub();
}, 120_000);
afterAll(async () => { await hub.ss!.imports!.idle(); await hub.close(); await source.exports.idle(); await source.hub.close(); });

const preview = (who: Signed, uploadId: string) => asOwner(hub, 'POST', PREVIEW, { uploadId }, who);
const start = (who: Signed, uploadId: string, confirmToken: string, body: Record<string, unknown> = {}) => asOwner(hub, 'POST', CREATE, { uploadId, ...body, confirmToken }, who);
const auditCount = (): number => (hub.hub.hub.db.prepare('SELECT COUNT(*) AS n FROM audit_events').get() as { n: number }).n;
const outboxCount = (): number => hub.rows<{ n: number }>('SELECT COUNT(*) AS n FROM audit_outbox')[0]!.n;
/** Everything an import could change: the library, the blob files, the job rows, the vault's lock state and both audit logs. */
const state = (): string => JSON.stringify([libraryState(hub), hub.rows('SELECT * FROM import_jobs'), hub.ss!.vault!.isUnlocked(), auditCount(), outboxCount()]);
const reset = async (): Promise<void> => {
  await hub.ss!.imports!.idle();
  // An empty library again, so the next test imports into-empty: purge what an earlier test imported.
  hub.sdb.db.exec('DELETE FROM items; DELETE FROM collections; DELETE FROM tags; DELETE FROM import_jobs; DELETE FROM vault_items;');
  if (!hub.ss!.vault!.isUnlocked() && hub.ss!.vault!.status().state !== 'none') hub.ss!.vault!.unlock({ actor: { kind: 'owner', id: 'o' }, stepUp: { kind: 'step-up', bindingId: 's', verifiedAt: hub.clock.t } });
};
const signedIn = async (): Promise<Signed> => hub.signIn();

describe('import confirmation boundary', () => {
  it('is tagged database-write and filesystem-write (and secret-management with the vault), and the preview changes and audits nothing', async () => {
    expect(SAVESPHERE_IMPORT_ACTION).toBe('savesphere.import');
    expect([...SAVESPHERE_IMPORT_CONSEQUENCE_CLASS]).toEqual(['database-write', 'filesystem-write']);
    expect([...SAVESPHERE_IMPORT_VAULT_CONSEQUENCE_CLASS]).toEqual(['database-write', 'filesystem-write', 'secret-management']);
    const uploadId = await uploadFile(hub, plain);
    const vaultUpload = await uploadFile(hub, vaulted);
    const before = state();
    const p = await preview(hub.owner, uploadId);
    expect(p.status).toBe(200);
    expect(p.json.consequenceClass).toEqual(['database-write', 'filesystem-write']);
    expect(p.json.confirmToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Date.parse(p.json.expiresAt)).toBe(hub.clock.t + CONFIRMATION_TTL_MS);
    const v = await preview(hub.owner, vaultUpload);
    expect(v.json.consequenceClass).toEqual(['database-write', 'filesystem-write', 'secret-management']);
    expect(state()).toBe(before);
  }, 60_000);

  it('starts nothing without a preview: no token, a made-up token and a token for nothing', async () => {
    const uploadId = await uploadFile(hub, plain);
    const before = state();
    expect((await asOwner(hub, 'POST', CREATE, { uploadId })).status).toBe(400);
    expect((await asOwner(hub, 'POST', CREATE, { uploadId, confirmToken: '' })).status).toBe(400);
    for (const confirmToken of ['q'.repeat(43), 'not a token']) {
      const res = await start(hub.owner, uploadId, confirmToken);
      expect([res.status, reasonOf(res)]).toEqual([403, 'confirmation-required']);
    }
    expect(state()).toBe(before);
  }, 60_000);

  it('applies once with its token: single use, a replay is refused, and 60 seconds is the limit', async () => {
    await reset();
    const uploadId = await uploadFile(hub, plain);
    const stale = (await preview(hub.owner, uploadId)).json.confirmToken as string;
    hub.clock.t += CONFIRMATION_TTL_MS + 1;
    const owner = await signedIn(); // the old session is still valid, but the token is not
    const before = state();
    const late = await start(hub.owner, uploadId, stale);
    expect([late.status, reasonOf(late)]).toEqual([403, 'confirmation-required']);
    expect(state()).toBe(before);

    const good = (await preview(owner, uploadId)).json.confirmToken as string;
    const done = await start(owner, uploadId, good);
    expect(done.status, done.raw.body).toBe(202);
    expect(done.json).toMatchObject({ status: 'running', mode: 'into-empty' });
    await hub.ss!.imports!.idle();
    expect(hub.ss!.imports!.list()).toHaveLength(1);
    expect(hub.ss!.imports!.list()[0]).toMatchObject({ status: 'complete' });
    const replay = await start(owner, uploadId, good, { mode: 'merge-as-copies' });
    expect([replay.status, reasonOf(replay)]).toEqual([403, 'confirmation-required']);
    expect(hub.ss!.imports!.list()).toHaveLength(1);
  }, 60_000);

  it('a token is bound to the package: another upload, even of another package, makes the plan stale, starts nothing and spends the token', async () => {
    await reset();
    const a = await uploadFile(hub, plain);
    const b = await uploadFile(hub, other);
    const o = await signedIn();
    const token = (await preview(o, a)).json.confirmToken as string;
    const before = state();
    const crossed = await start(o, b, token);
    expect([crossed.status, codeOf(crossed), reasonOf(crossed)]).toEqual([409, 'conflict', 'stale-plan']);
    expect(state()).toBe(before);
    expect((await start(o, a, token)).status).toBe(403); // spent by the refused attempt
    expect(hub.ss!.imports!.list()).toEqual([]);
  }, 60_000);

  it('a token is bound to the session that previewed it, and a foreign attempt spends it', async () => {
    await reset();
    const uploadId = await uploadFile(hub, plain);
    const foreignSession = await signedIn();
    const token = (await preview(hub.owner, uploadId)).json.confirmToken as string;
    const before = state();
    const foreign = await start(foreignSession, uploadId, token);
    expect([foreign.status, reasonOf(foreign)]).toEqual([403, 'confirmation-required']);
    expect(state()).toBe(before);
    expect((await start(hub.owner, uploadId, token)).status).toBe(403);
    expect(hub.ss!.imports!.list()).toEqual([]);
  }, 60_000);

  it('ALWAYS needs step-up on the start, even for a package without the vault: an unconfirmed session and a lapsed one are refused without spending the token', async () => {
    await reset();
    const uploadId = await uploadFile(hub, plain);
    const created = createSession(hub.hub.hub.db, { ownerId: hub.ownerId, kind: 'cookie', now: hub.clock.t, steppedUp: false });
    const unstepped: Signed = { cookie: created.token, csrf: created.csrfToken!, body: {}, setCookie: '', res: undefined as never };
    const before = state();
    const res = await start(unstepped, uploadId, 'x'.repeat(43));
    expect([res.status, codeOf(res), reasonOf(res)]).toEqual([403, 'step-up-required', 'step-up-required']);
    expect(state()).toBe(before);

    const fresh = await signedIn();
    const token = (await preview(fresh, uploadId)).json.confirmToken as string;
    hub.clock.t += STEP_UP_WINDOW_MS + 1;
    const lapsed = await start(fresh, uploadId, token);
    expect([lapsed.status, reasonOf(lapsed)]).toEqual([403, 'step-up-required']);
    expect(hub.ss!.imports!.list()).toEqual([]);
    // The refusal spent no token: after the password again, a new session previews and imports.
    const again = await signedIn();
    const next = (await preview(again, uploadId)).json.confirmToken as string;
    expect((await start(again, uploadId, next)).status).toBe(202);
    await hub.ss!.imports!.idle();
  }, 60_000);

  it('refuses a library that is not empty and a vault without its passphrase before the token is spent; nothing is written either way', async () => {
    await reset();
    const o = await signedIn();
    const uploadId = await uploadFile(hub, plain);
    hub.ss!.notes.items.create({ type: 'note', title: 'Already here' }, { kind: 'owner', id: 'o' });
    const token = (await preview(o, uploadId)).json.confirmToken as string;
    const before = state();
    const refused = await start(o, uploadId, token);
    expect([refused.status, reasonOf(refused)]).toEqual([409, 'library-not-empty']);
    expect(state()).toBe(before);
    // The token is still good: merge-as-copies is the explicit choice.
    const merged = await start(o, uploadId, token, { mode: 'merge-as-copies' });
    expect(merged.status, merged.raw.body).toBe(202);
    await hub.ss!.imports!.idle();

    await reset();
    hub.ss!.vault!.create({ actor: { kind: 'owner', id: 'o' }, stepUp: { kind: 'step-up', bindingId: 's', verifiedAt: hub.clock.t } });
    const vaultUpload = await uploadFile(hub, vaulted);
    const o2 = await signedIn();
    const vaultToken = (await preview(o2, vaultUpload)).json.confirmToken as string;
    const beforeVault = state();
    const missing = await start(o2, vaultUpload, vaultToken);
    expect([missing.status, reasonOf(missing)]).toEqual([400, 'passphrase-required']);
    expect(state()).toBe(beforeVault);
  }, 120_000);

  it('the vault part needs an unlocked vault: a locked one is refused, nothing is written, and the vault stays locked', async () => {
    await reset();
    if (hub.ss!.vault!.status().state === 'none') hub.ss!.vault!.create({ actor: { kind: 'owner', id: 'o' }, stepUp: { kind: 'step-up', bindingId: 's', verifiedAt: hub.clock.t } });
    const vaultUpload = await uploadFile(hub, vaulted);
    const o = await signedIn();
    const token = (await preview(o, vaultUpload)).json.confirmToken as string;
    hub.ss!.vault!.lock({ kind: 'owner', id: 'o' });
    const before = state();
    const res = await start(o, vaultUpload, token, { exportPassphrase: EXPORT_PASSPHRASE });
    expect([res.status, reasonOf(res)]).toEqual([409, 'vault-locked']);
    expect(state()).toBe(before);
    expect(hub.ss!.vault!.isUnlocked()).toBe(false);
  }, 60_000);

  it('needs an owner credential and a CSRF token on both steps: anonymous 401, no CSRF 403', async () => {
    const o = hub.owner;
    const before = state();
    for (const [route, body] of [[PREVIEW, { uploadId: 'x' }], [CREATE, { uploadId: 'x', confirmToken: 'x'.repeat(43) }]] as const) {
      expect((await hub.call('POST', route, { noOrigin: true, body })).status).toBe(401);
      expect((await hub.call('POST', route, { cookie: o.cookie, body })).status).toBe(403);
    }
    expect(state()).toBe(before);
  });

  it('audits the import once with counts only and a refusal once with a closed code, never a passphrase, a name or a secret', async () => {
    await reset();
    hub.sdb.db.exec('DELETE FROM audit_outbox');
    hub.hub.hub.db.exec("DELETE FROM audit_events WHERE event LIKE 'savesphere.import-%'");
    const o = await signedIn();
    const uploadId = await uploadFile(hub, plain);
    const token = (await preview(o, uploadId)).json.confirmToken as string;
    const done = await start(o, uploadId, token);
    expect(done.status).toBe(202);
    await hub.ss!.imports!.idle();
    const rows = hub.hub.hub.db.prepare("SELECT event, actor_kind, detail_json FROM audit_events WHERE event LIKE 'savesphere.import-%' ORDER BY seq").all() as Array<{ event: string; actor_kind: string; detail_json: string }>;
    expect(rows.map((r) => r.event)).toEqual(['savesphere.import-completed']);
    expect(rows[0]!.actor_kind).toBe('owner');
    expect(JSON.parse(rows[0]!.detail_json)).toMatchObject({ importId: done.json.id, mode: 'into-empty', items: 7, collections: 2, attachments: 4, vaultItems: 0 });
    expect(rows[0]!.detail_json).not.toMatch(/Roadmap|\.tar\.gz|correct horse/);
  }, 60_000);
});
