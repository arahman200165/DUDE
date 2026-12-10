import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Value } from 'typebox/value';
import { HubApiError } from '@dude-devtools/api-client';
import {
  HUB_SAVESPHERE_IMPORT_PATHS, SaveSphereImportJob, SaveSphereImportJobsResponse, SaveSphereImportPreview, saveSphereImportJobPath,
} from '@dude-devtools/contracts/hub';
import { createSession } from '../auth/sessions.js';
import { openExportLibrary, ownerClient } from '../savesphere/export/export-fixture.js';
import type { ExportLibrary } from '../savesphere/export/export-fixture.js';
import { EXPORT_PASSPHRASE, changePart, entriesOf, exportPackage, flipByte, libraryState, startHub, uploadBytes, uploadFile, writeEntries } from '../savesphere/import/import-fixture.js';
import type { UploadHub } from './uploads-test-helpers.js';
import { asBearer, asOwner, auditRows, cacheControl, codeOf, mintVaultToken, reasonOf, vaultDevice } from './savesphere-vault-test-helpers.js';
import type { Signed } from './auth-test-helpers.js';

/**
 * The import routes (Milestone 886): the credential matrix (owner only), `no-store` on every answer, the contract shapes, the refusals through the envelope, the typed client over
 * the whole export, upload, preview, import flow and the audit rows. The verification rules are pinned in `savesphere/import/*.spec.ts` and the confirmation boundary in
 * `savesphere-import.confirmation-boundary.spec.ts`.
 */
const rel = (p: string): string => p.slice('/api/v1'.length);
const I = { preview: rel(HUB_SAVESPHERE_IMPORT_PATHS.preview), create: rel(HUB_SAVESPHERE_IMPORT_PATHS.create), jobs: rel(HUB_SAVESPHERE_IMPORT_PATHS.jobs) };
const jobPath = (id: string): string => rel(saveSphereImportJobPath(id));

let lib: ExportLibrary;
let plain: string;
let vaulted: string;
let bad: string;
const open: UploadHub[] = [];
let gate: Promise<void> | undefined;
const fresh = async (): Promise<UploadHub> => { const hub = await startHub({ imports: { hooks: { afterVerify: async () => { if (gate !== undefined) await gate; } } } }); open.push(hub); return hub; };

beforeAll(async () => {
  lib = await openExportLibrary({ vaultItems: 2 });
  plain = (await exportPackage(lib.hub)).file;
  vaulted = (await exportPackage(lib.hub, { passphrase: EXPORT_PASSPHRASE })).file;
  const entries = await entriesOf(plain);
  bad = await writeEntries(`${plain}.bad.tar.gz`, changePart(entries, entries.find((e) => e.path.startsWith('items/'))!.path, flipByte, false));
}, 120_000);
afterAll(async () => { for (const hub of open) await hub.close(); await lib.exports.idle(); await lib.hub.close(); });

const preview = (hub: UploadHub, uploadId: string, who: Signed = hub.owner) => asOwner(hub, 'POST', I.preview, { uploadId }, who);
const start = (hub: UploadHub, body: Record<string, unknown>, who: Signed = hub.owner) => asOwner(hub, 'POST', I.create, body, who);
const idle = (hub: UploadHub) => hub.ss!.imports!.idle();

describe('credentials', () => {
  it('answers 401 with no credential and 403 for a device token and for the Android vault token, on every route', async () => {
    const h = await fresh();
    const device = await vaultDevice(h);
    const { token: vaultToken } = await mintVaultToken(h, device);
    const routes: Array<[string, string, unknown?]> = [
      ['POST', I.preview, { uploadId: 'abc' }], ['POST', I.create, { uploadId: 'abc', confirmToken: 'x'.repeat(43) }], ['GET', I.jobs], ['GET', jobPath('any-id')],
    ];
    for (const [method, route, body] of routes) {
      const anonymous = await h.call(method, route, { noOrigin: true, ...(body === undefined ? {} : { body }) });
      expect([anonymous.status, route], `anonymous ${route}`).toEqual([401, route]);
      const asDevice = await asBearer(h, device.token, method, route, body);
      expect([asDevice.status, route], `device ${route}`).toEqual([403, route]);
      const asVault = await asBearer(h, vaultToken, method, route, body);
      expect([asVault.status, route], `vault token ${route}`).toEqual([403, route]);
    }
    expect(h.ss!.imports!.list()).toEqual([]);
  }, 60_000);

  it('refuses a cookie POST without the CSRF token and starts nothing, spending no token', async () => {
    const h = await fresh();
    const uploadId = await uploadFile(h, plain);
    const token = (await preview(h, uploadId)).json.confirmToken as string;
    expect((await h.call('POST', I.create, { cookie: h.owner.cookie, body: { uploadId, confirmToken: token } })).status).toBe(403);
    expect((await h.call('POST', I.preview, { cookie: h.owner.cookie, body: { uploadId } })).status).toBe(403);
    expect(h.ss!.imports!.list()).toEqual([]);
    expect((await start(h, { uploadId, confirmToken: token })).status).toBe(202);
    await idle(h);
  }, 60_000);

  it('serves an owner bearer session (always stepped up) like the cookie', async () => {
    const h = await fresh();
    const device = await vaultDevice(h);
    const bearer = createSession(h.hub.hub.db, { ownerId: h.ownerId, kind: 'bearer', deviceId: device.id, now: h.clock.t }).token;
    expect((await asBearer(h, bearer, 'GET', I.jobs)).status).toBe(200);
    // The upload belongs to the OWNER principal, so a bearer session of the same owner may import it.
    const uploadId = await uploadFile(h, plain);
    const p = await asBearer(h, bearer, 'POST', I.preview, { uploadId });
    expect(p.status, p.raw.body).toBe(200);
    const s = await asBearer(h, bearer, 'POST', I.create, { uploadId, confirmToken: p.json.confirmToken });
    expect(s.status, s.raw.body).toBe(202);
    await idle(h);
    expect(h.ss!.imports!.get(s.json.id)).toMatchObject({ status: 'complete', items: 7 });
  }, 60_000);
});

describe('no-store and the contract', () => {
  it('sends no-store on every answer, errors and validation failures included', async () => {
    const h = await fresh();
    const uploadId = await uploadFile(h, plain);
    const results = [
      await preview(h, uploadId),
      await asOwner(h, 'POST', I.preview, {}), // schema failure
      await asOwner(h, 'POST', I.preview, { uploadId: 'no such/upload' }), // schema failure
      await preview(h, 'missing-upload'),
      await asOwner(h, 'POST', I.create, { uploadId }), // schema failure (no token)
      await start(h, { uploadId, confirmToken: 'q'.repeat(43) }), // made-up token
      await asOwner(h, 'GET', I.jobs),
      await asOwner(h, 'GET', jobPath('nope')),
      await h.call('GET', I.jobs, { noOrigin: true }),
    ];
    expect(results.map((r) => r.status)).toEqual([200, 400, 400, 404, 400, 403, 200, 404, 401]);
    for (const res of results) expect(cacheControl(res), `${res.status}`).toMatch(/no-store/);
  }, 60_000);

  it('answers the preview, the job and the list in their schemas', async () => {
    const h = await fresh();
    const uploadId = await uploadFile(h, plain);
    const p = await preview(h, uploadId);
    expect(Value.Check(SaveSphereImportPreview, p.json)).toBe(true);
    expect(p.json.consequenceClass).toEqual(['database-write', 'filesystem-write']);
    expect(p.json.summary).toMatchObject({ action: 'savesphere.import', items: 7, library: { empty: true }, vault: { present: false }, modes: { intoEmpty: true, mergeAsCopies: true } });
    const started = await start(h, { uploadId, confirmToken: p.json.confirmToken });
    expect(started.status).toBe(202);
    expect(Value.Check(SaveSphereImportJob, started.json)).toBe(true);
    await idle(h);
    const job = (await asOwner(h, 'GET', jobPath(started.json.id))).json;
    expect(Value.Check(SaveSphereImportJob, job)).toBe(true);
    expect(job).toMatchObject({ status: 'complete', mode: 'into-empty', items: 7, includesVault: false, error: null, exportId: expect.any(String) });
    const list = await asOwner(h, 'GET', I.jobs);
    expect(Value.Check(SaveSphereImportJobsResponse, list.json)).toBe(true);
    expect(list.json.jobs.map((j: { id: string }) => j.id)).toEqual([job.id]);
    expect(list.json.retainLimit).toBe(25);
    const missing = await asOwner(h, 'GET', jobPath('nope'));
    expect([missing.status, codeOf(missing), reasonOf(missing)]).toEqual([404, 'not-found', 'not-found']);
    const vaultPreview = await (async () => { const v = await uploadFile(h, vaulted); return preview(h, v); })();
    expect(vaultPreview.json.consequenceClass).toEqual(['database-write', 'filesystem-write', 'secret-management']);
    expect(vaultPreview.json.summary.vault).toEqual({ present: true, items: 2, passphraseRequired: true });
  }, 60_000);
});

describe('refusals through the envelope', () => {
  it('answers a package that fails verification with 400 import-refused, the closed code in the message, an audit row and nothing written', async () => {
    const h = await fresh();
    const uploadId = await uploadFile(h, bad);
    const before = libraryState(h);
    const res = await preview(h, uploadId);
    expect([res.status, codeOf(res), reasonOf(res)]).toEqual([400, 'bad-request', 'import-refused']);
    expect((res.json as { error: { message: string } }).error.message).toContain('(part-damaged)');
    expect(libraryState(h)).toBe(before);
    const rows = auditRows(h, 'savesphere.import-%');
    expect(rows.map((r) => r.event)).toEqual(['savesphere.import-refused']);
    expect(rows[0]!.actor_kind).toBe('owner');
    expect(JSON.parse(rows[0]!.detail_json)).toMatchObject({ reason: 'part-damaged', stage: 'preview' });
    expect(rows[0]!.detail_json).not.toMatch(/items\/|\.md|Roadmap/);
  }, 60_000);

  it('answers a library that is not empty with 409 library-not-empty before the token is spent, and merge-as-copies then works with the same token', async () => {
    const h = await fresh();
    h.ss!.notes.items.create({ type: 'note', title: 'Already here' }, { kind: 'owner', id: 'o' });
    const uploadId = await uploadFile(h, plain);
    const p = await preview(h, uploadId);
    expect(p.json.summary).toMatchObject({ library: { empty: false }, modes: { intoEmpty: false, mergeAsCopies: true } });
    const refused = await start(h, { uploadId, confirmToken: p.json.confirmToken });
    expect([refused.status, codeOf(refused), reasonOf(refused)]).toEqual([409, 'conflict', 'library-not-empty']);
    expect(h.ss!.imports!.list()).toEqual([]);
    const merged = await start(h, { uploadId, mode: 'merge-as-copies', confirmToken: p.json.confirmToken });
    expect(merged.status, merged.raw.body).toBe(202);
    await idle(h);
    expect(h.ss!.imports!.get(merged.json.id)).toMatchObject({ status: 'complete', mode: 'merge-as-copies' });
    expect(h.rows<{ n: number }>('SELECT COUNT(*) AS n FROM items')[0]!.n).toBe(8);
  }, 60_000);

  it('answers 409 import-in-progress while one runs', async () => {
    const h = await fresh();
    const uploadId = await uploadFile(h, plain);
    let release!: () => void;
    gate = new Promise<void>((resolve) => { release = resolve; });
    try {
      const first = await start(h, { uploadId, mode: 'merge-as-copies', confirmToken: (await preview(h, uploadId)).json.confirmToken });
      expect(first.status).toBe(202);
      const second = await start(h, { uploadId, mode: 'merge-as-copies', confirmToken: (await preview(h, uploadId)).json.confirmToken });
      expect([second.status, reasonOf(second)]).toEqual([409, 'import-in-progress']);
      expect((await asOwner(h, 'GET', jobPath(first.json.id))).json.status).toBe('running');
    } finally {
      release();
      gate = undefined;
    }
    await idle(h);
  }, 60_000);

  it('answers an unknown upload with 404, an unfinished upload with 409 upload-not-complete and a bad upload id with 400', async () => {
    const h = await fresh();
    expect((await preview(h, 'nope')).status).toBe(404);
    const created = await h.create({ size: 1000, chunkSize: 1024 * 1024, name: 'half.tar.gz', mime: 'application/gzip' });
    const half = await preview(h, created.json.uploadId as string);
    expect([half.status, reasonOf(half)]).toEqual([409, 'upload-not-complete']);
  }, 60_000);

  it('asks for the vault passphrase before the token is spent, and a locked vault is the vault error', async () => {
    const h = await fresh();
    h.ss!.vault!.create({ actor: { kind: 'owner', id: 'o' }, stepUp: { kind: 'step-up', bindingId: 's', verifiedAt: h.clock.t } });
    const uploadId = await uploadFile(h, vaulted);
    const p = await preview(h, uploadId);
    const token = p.json.confirmToken as string;
    const missing = await start(h, { uploadId, confirmToken: token });
    expect([missing.status, reasonOf(missing)]).toEqual([400, 'passphrase-required']);
    const both = await start(h, { uploadId, confirmToken: token, skipVault: true, exportPassphrase: EXPORT_PASSPHRASE });
    expect([both.status, reasonOf(both)]).toEqual([400, 'invalid']);
    h.ss!.vault!.lock({ kind: 'owner', id: 'o' });
    const locked = await start(h, { uploadId, confirmToken: token, exportPassphrase: EXPORT_PASSPHRASE });
    expect([locked.status, reasonOf(locked)]).toEqual([409, 'vault-locked']);
    expect(h.ss!.imports!.list()).toEqual([]);
    // None of those spent the token: skipping the vault works with it.
    const skipped = await start(h, { uploadId, confirmToken: token, skipVault: true });
    expect(skipped.status, skipped.raw.body).toBe(202);
    await idle(h);
    expect(h.ss!.imports!.get(skipped.json.id)).toMatchObject({ status: 'complete', includesVault: false });
  }, 60_000);

  it('reports a wrong export passphrase as a failed job with the closed code, and nothing imported', async () => {
    const h = await fresh();
    h.ss!.vault!.create({ actor: { kind: 'owner', id: 'o' }, stepUp: { kind: 'step-up', bindingId: 's', verifiedAt: h.clock.t } });
    const uploadId = await uploadFile(h, vaulted);
    const before = libraryState(h);
    const p = await preview(h, uploadId);
    const started = await start(h, { uploadId, confirmToken: p.json.confirmToken, exportPassphrase: 'a wrong passphrase entirely' });
    expect(started.status).toBe(202);
    await idle(h);
    const job = (await asOwner(h, 'GET', jobPath(started.json.id))).json;
    expect(job).toMatchObject({ status: 'failed', error: 'vault-passphrase-wrong', items: 0, vaultItems: 0 });
    expect(libraryState(h)).toBe(before);
    const rows = auditRows(h, 'savesphere.import-%');
    expect(rows.map((r) => r.event)).toEqual(['savesphere.import-refused']);
    expect(rows[0]!.detail_json).not.toMatch(/wrong passphrase|correct horse/);
  }, 60_000);
});

describe('the typed client, end to end', () => {
  it('exports on one Hub, uploads the package to another, previews, imports, polls and lists', async () => {
    const source = ownerClient(lib.hub);
    const exportPreview = await source.saveSphereExportPreview(undefined);
    const exported = await source.saveSphereExportStart(undefined, { confirmToken: exportPreview.confirmToken });
    await lib.exports.idle();
    const download = await source.saveSphereExportDownload(undefined, exported.id);

    const h = await fresh();
    const uploadId = await uploadBytes(h, download.bytes);
    const client = ownerClient(h);
    const p = await client.saveSphereImportPreview(undefined, { uploadId });
    expect(p.summary).toMatchObject({ items: 7, notes: 6, files: 1, collections: 2, library: { empty: true } });
    const job = await client.saveSphereImportStart(undefined, { uploadId, confirmToken: p.confirmToken });
    expect(job.status).toBe('running');
    await idle(h);
    const done = await client.saveSphereImportJob(undefined, job.id);
    expect(done).toMatchObject({ status: 'complete', items: 7, collections: 2, attachments: 4 });
    expect((await client.saveSphereImportJobs(undefined)).jobs.map((j) => j.id)).toEqual([job.id]);
    await expect(client.saveSphereImportJob(undefined, 'nope')).rejects.toMatchObject({ status: 404, reason: 'not-found' });
    await expect(client.saveSphereImportStart(undefined, { uploadId, confirmToken: p.confirmToken })).rejects.toBeInstanceOf(HubApiError);
    await expect(client.saveSphereImportPreview(undefined, { uploadId: 'nope' })).rejects.toMatchObject({ status: 404 });
    // The audit trail has the one completed import with counts only.
    const rows = auditRows(h, 'savesphere.import-%');
    expect(rows.map((r) => r.event)).toEqual(['savesphere.import-completed']);
    expect(JSON.parse(rows[0]!.detail_json)).toMatchObject({ items: 7, collections: 2, attachments: 4, mode: 'into-empty' });
  }, 120_000);
});
