import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { STEP_UP_WINDOW_MS, createSession } from '../auth/sessions.js';
import { Value } from 'typebox/value';
import { HubApiError } from '@dude-devtools/api-client';
import {
  HUB_SAVESPHERE_IMPORTS_GRAPH_PATH, HUB_SAVESPHERE_IMPORTS_PATHS, SaveSphereImportReport, SaveSphereImportRun, SaveSphereImportRunPreview, SaveSphereImportRunsResponse, SaveSphereImportSourcesResponse,
  saveSphereImportRunCancelPath, saveSphereImportRunCommitPath, saveSphereImportRunFetchPath, saveSphereImportRunPath, saveSphereImportRunPreviewPath, saveSphereImportRunReportPath,
} from '@dude-devtools/contracts/hub';
import type { EnqueueInput } from '../queue/job-queue.js';
import { TEST_SOURCE_KIND, zipOf } from '../savesphere/import/import-run-fixture.js';
import { uploadBytes } from '../savesphere/import/import-fixture.js';
import { PASSWORD, cookieValueOf } from './auth-test-helpers.js';
import { startUploadHub } from './uploads-test-helpers.js';
import type { UploadHub } from './uploads-test-helpers.js';
import { asBearer, asOwner, auditRows, bearerClient, cacheControl, codeOf, mintVaultToken, reasonOf, vaultDevice } from './savesphere-vault-test-helpers.js';

/**
 * The import framework's routes (32-SS3, Milestone 912, PD-197): the credential matrix (owner only, step-up for the commit), `no-store` on every answer, the contract shapes, the refusals through the
 * envelope, the unavailable Hub, the typed client over the whole stage, preview, commit, report flow, and the audit rows (ids and counts only). The pipeline itself is pinned in
 * `savesphere/import/import-run-service.spec.ts`.
 */
const rel = (p: string): string => p.slice('/api/v1'.length);
const R = { sources: rel(HUB_SAVESPHERE_IMPORTS_PATHS.sources), runs: rel(HUB_SAVESPHERE_IMPORTS_PATHS.runs) };
const runPath = (id: string): string => rel(saveSphereImportRunPath(id));

const queued: EnqueueInput[] = [];
let hub: UploadHub;
let bare: UploadHub;
let session: { cookie: string; csrf: string } | undefined;
/** An owner bearer session (always stepped up), made before any spec moves the clock. */
let bearer = '';

beforeAll(async () => {
  const enqueue = (input: EnqueueInput): { id: string; created: boolean } => { queued.push(input); return { id: `job-${queued.length}`, created: true }; };
  hub = await startUploadHub({ saveSphere: true, importRuns: { enqueue }, rateLimit: { flood: { perMinute: 6_000_000, burst: 1_000_000 }, read: { perMinute: 6_000_000, burst: 1_000_000 } } });
  bare = await startUploadHub({ saveSphere: true });
  const device = await vaultDevice(hub);
  bearer = createSession(hub.hub.hub.db, { ownerId: hub.ownerId, kind: 'bearer', deviceId: device.id, now: hub.clock.t }).token;
}, 60_000);
afterAll(async () => { await hub.close(); await bare.close(); });

const owner = (method: string, path: string, body?: unknown) => (session === undefined ? asOwner(hub, method, path, body) : hub.call(method, path, { cookie: session.cookie, csrf: session.csrf, ...(body === undefined ? {} : { body }) }));
const service = () => hub.ss!.importRuns!;
const upload = (files: Record<string, string>, name = 'export.zip'): Promise<string> => uploadBytes(hub, zipOf(files), name, 'application/zip');
const stage = async (files: Record<string, string> = { 'a.md': 'alpha body', 'b.md': 'beta body' }): Promise<string> => {
  const res = await owner('POST', R.runs, { uploadId: await upload(files), sourceKind: TEST_SOURCE_KIND, fileName: 'My Export.zip' });
  expect(res.status, res.raw.body).toBe(202);
  return res.json.id as string;
};
const stepUp = async (): Promise<void> => {
  const stepped = await hub.call('POST', '/auth/step-up', { cookie: hub.owner.cookie, csrf: hub.owner.csrf, body: { password: PASSWORD } });
  expect(stepped.status, stepped.raw.body).toBe(200);
  session = { cookie: cookieValueOf(stepped.setCookie), csrf: stepped.json.csrfToken as string };
};

describe('credentials', () => {
  it('answers 401 with no credential and 403 for a device token and for the Android vault token, on every route', async () => {
    const device = await vaultDevice(hub);
    const { token: vaultToken } = await mintVaultToken(hub, device);
    const id = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    const routes: Array<[string, string, unknown?]> = [
      ['GET', R.sources], ['POST', R.runs, { uploadId: 'abc', sourceKind: TEST_SOURCE_KIND }], ['GET', R.runs], ['GET', runPath(id)], ['GET', rel(saveSphereImportRunPreviewPath(id))],
      ['POST', rel(saveSphereImportRunCommitPath(id)), { digest: 'a'.repeat(64) }], ['POST', rel(saveSphereImportRunCancelPath(id))], ['GET', rel(saveSphereImportRunReportPath(id))],
      // Milestone 918: a run from a Microsoft connection, and its fetch.
      ['POST', rel(HUB_SAVESPHERE_IMPORTS_GRAPH_PATH), { connectionId: id, sourceKind: 'onenote' }], ['POST', rel(saveSphereImportRunFetchPath(id)), { digest: 'a'.repeat(64) }],
    ];
    for (const [method, route, body] of routes) {
      const anonymous = await hub.call(method, route, { noOrigin: true, ...(body === undefined ? {} : { body }) });
      expect([anonymous.status, route], `anonymous ${route}`).toEqual([401, route]);
      expect([(await asBearer(hub, device.token, method, route, body)).status, route], `device ${route}`).toEqual([403, route]);
      expect([(await asBearer(hub, vaultToken, method, route, body)).status, route], `vault token ${route}`).toEqual([403, route]);
    }
    expect(service().list()).toEqual([]);
  });

  it('refuses a cookie POST without the CSRF token and stages nothing', async () => {
    const uploadId = await upload({ 'a.md': 'x' });
    const res = await hub.call('POST', R.runs, { cookie: hub.owner.cookie, body: { uploadId, sourceKind: TEST_SOURCE_KIND } });
    expect(res.status).toBe(403);
    expect(service().list()).toEqual([]);
  });
});

describe('the Microsoft Graph routes (Milestone 918)', () => {
  it('refuses a Graph run on a Hub with no Microsoft access (400) and a fetch of a run that is not a Microsoft import (400) or does not exist (404), all no-store', async () => {
    const none = await owner('POST', rel(HUB_SAVESPHERE_IMPORTS_GRAPH_PATH), { connectionId: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', sourceKind: 'onenote' });
    expect([none.status, codeOf(none), reasonOf(none)]).toEqual([400, 'bad-request', 'invalid']);
    // Only the two Graph source kinds validate.
    expect((await owner('POST', rel(HUB_SAVESPHERE_IMPORTS_GRAPH_PATH), { connectionId: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', sourceKind: 'evernote-enex' })).status).toBe(400);
    const id = await stage();
    const notGraph = await owner('POST', rel(saveSphereImportRunFetchPath(id)), { digest: 'a'.repeat(64) });
    expect([notGraph.status, reasonOf(notGraph)]).toEqual([400, 'invalid']);
    const unknown = await owner('POST', rel(saveSphereImportRunFetchPath('ABCDEFGHIJKLMNOPQRSTUVWXYZ')), { digest: 'a'.repeat(64) });
    expect([unknown.status, reasonOf(unknown)]).toEqual([404, 'not-found']);
    for (const res of [none, notGraph, unknown]) expect(cacheControl(res)).toMatch(/no-store/);
    expect(service().list().filter((r) => r.sourceKind === 'onenote')).toEqual([]);
  });
});

describe('the routes', () => {
  it('lists the sources, stages a run (202), shows it, previews it and lists it in their schemas, all no-store', async () => {
    const sources = await owner('GET', R.sources);
    expect(sources.status).toBe(200);
    expect(Value.Check(SaveSphereImportSourcesResponse, sources.json)).toBe(true);
    expect(sources.json.sources).toEqual([{ kind: TEST_SOURCE_KIND, label: 'Test source', accepts: ['zip', 'file'] }]);

    const id = await stage();
    const staged = await owner('GET', runPath(id));
    expect(Value.Check(SaveSphereImportRun, staged.json)).toBe(true);
    expect(staged.json).toMatchObject({ state: 'staged', fileName: 'My Export.zip', sourceKind: TEST_SOURCE_KIND });
    expect(queued.at(-1)).toMatchObject({ kind: 'import.parse', payload: { runId: id } });
    // Not previewable before the parse.
    const early = await owner('GET', rel(saveSphereImportRunPreviewPath(id)));
    expect([early.status, reasonOf(early), codeOf(early)]).toEqual([409, 'import-run-state', 'conflict']);

    await service().runParse({ runId: id }, 1);
    const preview = await owner('GET', rel(saveSphereImportRunPreviewPath(id)));
    expect(preview.status, preview.raw.body).toBe(200);
    expect(Value.Check(SaveSphereImportRunPreview, preview.json)).toBe(true);
    expect(preview.json.plan).toEqual({ create: 2, newVersion: 0, unchanged: 0 });
    const list = await owner('GET', R.runs);
    expect(Value.Check(SaveSphereImportRunsResponse, list.json)).toBe(true);
    expect((list.json.runs as Array<{ id: string }>).map((r) => r.id)).toContain(id);
    for (const res of [sources, staged, early, preview, list]) expect(cacheControl(res)).toMatch(/no-store/);
  });

  it('refuses the commit without a recent step-up and spends nothing, then commits with the preview digest and reports', async () => {
    const id = await stage({ 'c.md': 'gamma', 'd.md': 'delta' });
    await service().runParse({ runId: id }, 1);
    const digest = service().preview(id).digest;
    hub.clock.t += STEP_UP_WINDOW_MS + 1;
    const lapsed = await owner('POST', rel(saveSphereImportRunCommitPath(id)), { digest });
    expect([lapsed.status, codeOf(lapsed)]).toEqual([403, 'step-up-required']);
    expect(service().get(id)!.state).toBe('previewed');
    await stepUp();
    const started = await owner('POST', rel(saveSphereImportRunCommitPath(id)), { digest });
    expect(started.status, started.raw.body).toBe(202);
    expect(started.json.state).toBe('committing');
    expect(queued.at(-1)).toMatchObject({ kind: 'import.commit', payload: { runId: id } });
    await service().runCommit({ runId: id }, 1);
    const report = await owner('GET', rel(saveSphereImportRunReportPath(id)));
    expect(report.status, report.raw.body).toBe(200);
    expect(Value.Check(SaveSphereImportReport, report.json)).toBe(true);
    expect(report.json).toMatchObject({ state: 'committed', counts: { staged: 2, created: 2, failed: 0 } });
    const rows = auditRows(hub, 'savesphere.import-%').filter((r) => r.detail_json.includes(id));
    expect(rows.map((r) => r.event)).toEqual(['savesphere.import-staged', 'savesphere.import-committed']);
    for (const row of rows) for (const secret of ['gamma', 'delta', 'My Export', 'c.md']) expect(row.detail_json).not.toContain(secret);
  });

  it('refuses a stale digest (409 stale-plan), a malformed body (400) and an unknown run (404), cancels (200) and refuses a second cancel (409)', async () => {
    await stepUp();
    const id = await stage();
    await service().runParse({ runId: id }, 1);
    const stale = await owner('POST', rel(saveSphereImportRunCommitPath(id)), { digest: 'f'.repeat(64) });
    expect([stale.status, reasonOf(stale)]).toEqual([409, 'stale-plan']);
    expect((await owner('POST', rel(saveSphereImportRunCommitPath(id)), { digest: 'short' })).status).toBe(400);
    expect((await owner('POST', rel(saveSphereImportRunCommitPath(id)), {})).status).toBe(400);
    const missing = await owner('GET', runPath('0123456789ABCDEFGHIJKLMNOP'));
    expect([missing.status, reasonOf(missing)]).toEqual([404, 'not-found']);
    const report = await owner('GET', rel(saveSphereImportRunReportPath(id)));
    expect([report.status, reasonOf(report)]).toEqual([409, 'import-run-state']);

    const cancelled = await owner('POST', rel(saveSphereImportRunCancelPath(id)));
    expect(cancelled.status, cancelled.raw.body).toBe(200);
    expect(cancelled.json.state).toBe('cancelled');
    const again = await owner('POST', rel(saveSphereImportRunCancelPath(id)));
    expect([again.status, reasonOf(again)]).toEqual([409, 'import-run-state']);
    expect(auditRows(hub, 'savesphere.import-cancelled').filter((r) => r.detail_json.includes(id))).toHaveLength(1);
  });

  it('refuses a bad stage request: unknown source, unknown or foreign upload, malformed body, with the envelope and no-store', async () => {
    const uploadId = await upload({ 'a.md': 'x' });
    const unknown = await owner('POST', R.runs, { uploadId, sourceKind: 'no-such-source' });
    expect([unknown.status, reasonOf(unknown)]).toEqual([400, 'invalid']);
    const missing = await owner('POST', R.runs, { uploadId: 'missing-upload', sourceKind: TEST_SOURCE_KIND });
    expect([missing.status, reasonOf(missing)]).toEqual([404, 'not-found']);
    const results = [unknown, missing, await owner('POST', R.runs, {}), await owner('POST', R.runs, { uploadId: 'bad id!', sourceKind: TEST_SOURCE_KIND }), await owner('POST', R.runs, { uploadId, sourceKind: 'Bad Kind' })];
    expect(results.map((r) => r.status)).toEqual([400, 404, 400, 400, 400]);
    for (const res of results) expect(cacheControl(res)).toMatch(/no-store/);
  });

  it('a hostile archive ends the run failed archive-refused, visible on the run and in the audit, with no archive text in either', async () => {
    const id = await stage({ '../escape-name-xyz.md': 'x' });
    await service().runParse({ runId: id }, 1);
    const run = await owner('GET', runPath(id));
    expect(run.json).toMatchObject({ state: 'failed', error: 'archive-refused' });
    const refused = auditRows(hub, 'savesphere.import-refused').filter((r) => r.detail_json.includes(id));
    expect(refused).toHaveLength(1);
    expect(refused[0]!.detail_json).not.toContain('escape-name');
    expect(JSON.stringify(run.json)).not.toContain('escape-name');
  });
});

describe('the typed client', () => {
  it('drives stage, preview, commit and report with an owner bearer session (always stepped up)', async () => {
    const client = bearerClient(hub);
    const uploadId = await upload({ 'x.md': 'client body', 'y.url': 'https://example.test/y' });
    const run = await client.saveSphereImportStage(bearer, { uploadId, sourceKind: TEST_SOURCE_KIND });
    expect(run.state).toBe('staged');
    await service().runParse({ runId: run.id }, 1);
    expect((await client.saveSphereImportSources(bearer)).sources).toHaveLength(1);
    const preview = await client.saveSphereImportRunPreview(bearer, run.id);
    expect(preview.types).toEqual({ notes: 1, bookmarks: 1, files: 0 });
    expect((await client.saveSphereImportRunCommit(bearer, run.id, preview.digest)).state).toBe('committing');
    await service().runCommit({ runId: run.id }, 1);
    expect((await client.saveSphereImportRun(bearer, run.id)).state).toBe('committed');
    expect((await client.saveSphereImportRunReport(bearer, run.id)).counts).toMatchObject({ created: 2 });
    expect((await client.saveSphereImportRuns(bearer)).runs.map((r) => r.id)).toContain(run.id);
    const cancelled = await client.saveSphereImportRunCancel(bearer, run.id).catch((error: unknown) => error);
    expect(cancelled).toBeInstanceOf(HubApiError);
    expect((cancelled as HubApiError).status).toBe(409);
  });
});

describe('a Hub without import support', () => {
  it('answers 409 unavailable on every route and still needs the owner', async () => {
    const routes: Array<[string, string, unknown?]> = [
      ['GET', R.sources], ['POST', R.runs, { uploadId: 'abc', sourceKind: TEST_SOURCE_KIND }], ['GET', R.runs], ['GET', runPath('ABCDEFGHIJKLMNOPQRSTUVWXYZ')], ['GET', rel(saveSphereImportRunPreviewPath('ABCDEFGHIJKLMNOPQRSTUVWXYZ'))],
      ['POST', rel(saveSphereImportRunCancelPath('ABCDEFGHIJKLMNOPQRSTUVWXYZ'))], ['GET', rel(saveSphereImportRunReportPath('ABCDEFGHIJKLMNOPQRSTUVWXYZ'))],
    ];
    for (const [method, route, body] of routes) {
      const res = await asOwner(bare, method, route, body);
      expect([res.status, reasonOf(res), route]).toEqual([409, 'unavailable', route]);
      expect(cacheControl(res)).toMatch(/no-store/);
      expect((await bare.call(method, route, { noOrigin: true, ...(body === undefined ? {} : { body }) })).status).toBe(401);
    }
  });
});
