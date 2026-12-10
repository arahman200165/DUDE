import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Value } from 'typebox/value';
import { createHubClient, HubApiError } from '@dude-devtools/api-client';
import type { HubTransport } from '@dude-devtools/api-client';
import { SaveSphereErrorEnvelope, SaveSphereHistoryCompareResponse, SaveSphereHistoryResponse, SaveSphereHistoryRestoreResponse, SaveSphereHistorySettings } from '@dude-devtools/contracts/hub';
import { updateToBase64 } from '@dude-devtools/savesphere-doc';
import { ensureLayout } from '../config/data-dir.js';
import { openSaveSphereDb } from '../savesphere-db/open.js';
import type { SaveSphereDb } from '../savesphere-db/open.js';
import { addParagraph, replica } from '../savesphere/docs/doc-test-helpers.js';
import { createHubSaveSphere } from '../savesphere/docs/wire.js';
import type { HubSaveSphere } from '../savesphere/docs/wire.js';
import { audit, listAudit } from '../security/audit.js';
import { startAuthHub } from './auth-test-helpers.js';
import type { ApiResult, AuthHub, Signed } from './auth-test-helpers.js';
import { enrolled } from './device-test-helpers.js';
import { request, tempDir } from './test-helpers.js';

/**
 * The SaveSphere version history routes (32-SS2, Milestone 873) against the real Hub over a real savesphere.db: credentials and CSRF, 404s and refusals, a
 * restore end to end that is undoable, the setting with its floors, the audit trail and the typed client. The rules themselves are in `savesphere/history-service.spec.ts`.
 */
const B = '/savesphere';

describe('SaveSphere history routes', () => {
  let h: AuthHub;
  let owner: Signed;
  let sdb: SaveSphereDb;
  let ss: HubSaveSphere;
  let bearer: string;

  beforeAll(async () => {
    const root = tempDir('hub-savesphere-history-');
    const opened = openSaveSphereDb(ensureLayout(root));
    if (opened.status !== 'ready') throw new Error('savesphere.db not ready');
    sdb = opened.store;
    ss = createHubSaveSphere({ db: sdb.db, hubDb: () => h.hub.hub.db, auditWriter: (input) => audit(h.hub.hub.db, input) });
    h = await startAuthHub({ dataRoot: root, saveSphereDocs: { store: ss.docs }, saveSphereNotes: { services: ss.notes }, saveSphereHistory: { service: ss.history } });
    owner = await h.signIn();
    const { token } = await enrolled(h, owner);
    bearer = (await h.call('POST', '/auth/owner/bearer', { bearer: token, body: { password: 'a very long password' } })).json.accessToken as string;
  });
  afterAll(async () => {
    await h.close();
    ss.docs.dispose();
    sdb.close();
  });

  const call = (method: string, path: string, body?: unknown): Promise<ApiResult> => h.call(method, path, { cookie: owner.cookie, csrf: owner.csrf, ...(body === undefined ? {} : { body }) });
  const ok = async (method: string, path: string, body?: unknown, status = 200): Promise<any> => {
    const res = await call(method, path, body);
    expect(res.status, `${method} ${path} ${res.raw.body.slice(0, 300)}`).toBe(status);
    return res.json;
  };
  const reasonOf = (res: ApiResult): unknown => (res.json as { error?: { reason?: string } }).error?.reason;
  const newNote = (title: string): Promise<any> => ok('POST', `${B}/items`, { type: 'note', title }, 201);
  async function push(itemId: string, author: ReturnType<typeof replica>, ...paragraphs: string[]): Promise<void> {
    await ok('POST', `${B}/items/${itemId}/doc/updates`, { updates: author.edit((f) => paragraphs.forEach((text, i) => addParagraph(f, `p${f.length}-${i}`, text))).map((u) => ({ update: updateToBase64(u) })) });
  }

  it('is owner only: anonymous 401, a device token 403, a cookie without CSRF 403 on the restore and the setting write, owner cookie and bearer served', async () => {
    const note = await newNote('Guarded');
    const device = (await enrolled(h, owner)).token;
    const probes: Array<[string, string, unknown?]> = [
      ['GET', `${B}/items/${note.id}/history`], ['GET', `${B}/items/${note.id}/history/compare?from=meta.1&to=current`], ['POST', `${B}/items/${note.id}/history/meta.1/restore`],
      ['GET', `${B}/settings/history`], ['PUT', `${B}/settings/history`, { keepAllDays: 90, dailyUntilDays: 365 }],
    ];
    for (const [method, path, body] of probes) {
      expect((await h.call(method, path, { noOrigin: true, ...(body === undefined ? {} : { body }) })).status, `anonymous ${method} ${path}`).toBe(401);
      if (method !== 'GET') expect((await h.call(method, path, { cookie: owner.cookie, ...(body === undefined ? {} : { body }) })).status, `no csrf ${method} ${path}`).toBe(403);
      expect((await h.call(method, path, { bearer: device, noOrigin: true, ...(body === undefined ? {} : { body }) })).status, `device ${method} ${path}`).toBe(403);
    }
    expect((await h.call('GET', `${B}/items/${note.id}/history`, { bearer, noOrigin: true })).status).toBe(200);
    expect((await h.call('GET', `${B}/settings/history`, { bearer, noOrigin: true })).status).toBe(200);
    expect((await call('GET', `${B}/items/${note.id}/history`)).status).toBe(200);
  });

  it('lists versions with a schema-valid page and keyset paging, and answers 404 for an unknown item, version and a stranger', async () => {
    const note = await newNote('Listed');
    const author = replica();
    await push(note.id, author, 'one');
    ss.docs.createSnapshot(note.id, 'named', { label: 'Draft' });
    await ok('PATCH', `${B}/items/${note.id}`, { basedOnRevision: 1, patch: { title: 'Listed twice' } });
    const page = await ok('GET', `${B}/items/${note.id}/history`);
    expect(Value.Check(SaveSphereHistoryResponse, page)).toBe(true);
    expect(page.versions.map((v: { kind: string }) => v.kind).sort()).toEqual(['metadata', 'metadata', 'named']);
    expect(page.versions.find((v: { kind: string }) => v.kind === 'named')).toMatchObject({ label: 'Draft', source: 'document', seq: 1 });
    const first = await ok('GET', `${B}/items/${note.id}/history?limit=2`);
    expect(first.versions).toHaveLength(2);
    expect(first.nextCursor).not.toBeNull();
    const rest = await ok('GET', `${B}/items/${note.id}/history?limit=2&cursor=${encodeURIComponent(first.nextCursor)}`);
    expect([...first.versions, ...rest.versions].map((v: { id: string }) => v.id)).toEqual(page.versions.map((v: { id: string }) => v.id));
    expect(rest.nextCursor).toBeNull();

    for (const path of [`${B}/items/missing/history`, `${B}/items/missing/history/compare?from=meta.1&to=current`]) {
      const res = await call('GET', path);
      expect([res.status, reasonOf(res)], path).toEqual([404, 'not-found']);
      expect(Value.Check(SaveSphereErrorEnvelope, res.json)).toBe(true);
    }
    const unknown = await call('POST', `${B}/items/${note.id}/history/doc.nope/restore`);
    expect([unknown.status, reasonOf(unknown)]).toEqual([404, 'not-found']);
    const stranger = await newNote('Stranger');
    const namedOfNote = page.versions.find((v: { kind: string }) => v.kind === 'named').id as string;
    expect((await call('POST', `${B}/items/${stranger.id}/history/${namedOfNote}/restore`)).status).toBe(404);
    expect((await call('GET', `${B}/items/${stranger.id}/history/compare?from=${namedOfNote}&to=current`)).status).toBe(404);
  });

  it('validates the shape of cursors, limits and version ids', async () => {
    const note = await newNote('Shapes');
    expect((await call('GET', `${B}/items/${note.id}/history?cursor=%25%25`)).status).toBe(400);
    expect((await call('GET', `${B}/items/${note.id}/history?limit=0`)).status).toBe(400);
    expect((await call('GET', `${B}/items/${note.id}/history/compare?from=meta.1`)).status).toBe(400);
    expect((await call('GET', `${B}/items/${note.id}/history/compare?from=garbage&to=current`)).status).toBe(400);
    expect((await call('POST', `${B}/items/${note.id}/history/current/restore`)).status).toBe(400);
    expect(reasonOf(await call('GET', `${B}/items/${note.id}/history/compare?from=current&to=current`))).toBe('invalid');
  });

  it('compares versions and restores one end to end; the restore is undoable and audited without text', async () => {
    const note = await newNote('Restorable');
    const author = replica();
    await push(note.id, author, 'keep this line');
    const named = ss.docs.createSnapshot(note.id, 'named', { label: 'Before' });
    await push(note.id, author, 'secret zebra addition');
    const compared = await ok('GET', `${B}/items/${note.id}/history/compare?from=doc.${named}&to=current`);
    expect(Value.Check(SaveSphereHistoryCompareResponse, compared)).toBe(true);
    expect(compared.from).toMatchObject({ kind: 'named', label: 'Before', text: 'keep this line' });
    expect(compared.lines).toEqual([{ op: 'same', text: 'keep this line' }, { op: 'add', text: 'secret zebra addition' }]);

    const restored = await ok('POST', `${B}/items/${note.id}/history/doc.${named}/restore`);
    expect(Value.Check(SaveSphereHistoryRestoreResponse, restored)).toBe(true);
    expect(restored).toMatchObject({ itemId: note.id, restoredVersionId: `doc.${named}`, changed: true });
    expect(restored.preRestoreVersionId).toMatch(/^doc\./);
    expect((await ok('GET', `${B}/items/${note.id}/history/compare?from=doc.${named}&to=current`)).lines.every((l: { op: string }) => l.op === 'same')).toBe(true);
    const listed = await ok('GET', `${B}/items/${note.id}/history`);
    expect(listed.versions.find((v: { id: string }) => v.id === restored.preRestoreVersionId)).toMatchObject({ kind: 'pre-restore' });

    const undo = await ok('POST', `${B}/items/${note.id}/history/${restored.preRestoreVersionId}/restore`);
    expect(undo.changed).toBe(true);
    const back = await ok('GET', `${B}/items/${note.id}/history/compare?from=doc.${named}&to=current`);
    expect(back.lines).toEqual([{ op: 'same', text: 'keep this line' }, { op: 'add', text: 'secret zebra addition' }]);
    expect((await ok('POST', `${B}/items/${note.id}/history/${restored.preRestoreVersionId}/restore`)).changed).toBe(false);

    const events = listAudit(h.hub.hub.db).filter((row) => row.event === 'savesphere.version-restored');
    expect(events).toHaveLength(2);
    expect(JSON.stringify(events)).not.toMatch(/zebra|keep this line/);
  });

  it('restores a metadata version', async () => {
    const note = await newNote('First name');
    await ok('PATCH', `${B}/items/${note.id}`, { basedOnRevision: 1, patch: { title: 'Second name', pinned: true } });
    const restored = await ok('POST', `${B}/items/${note.id}/history/meta.1/restore`);
    expect(restored).toMatchObject({ changed: true, preRestoreVersionId: null, seq: null });
    expect(await ok('GET', `${B}/items/${note.id}`)).toMatchObject({ title: 'First name', pinned: false, revision: 3 });
    expect((await ok('GET', `${B}/items/${note.id}/history`)).versions.filter((v: { source: string }) => v.source === 'metadata')).toHaveLength(3);
  });

  it('reads and writes the history setting, enforces the floors with a 400 and audits the change as counts', async () => {
    const initial = await ok('GET', `${B}/settings/history`);
    expect(Value.Check(SaveSphereHistorySettings, initial)).toBe(true);
    expect(initial.tiers).toEqual({ keepAllDays: 90, dailyUntilDays: 365 });
    const refused = await call('PUT', `${B}/settings/history`, { keepAllDays: 1, dailyUntilDays: 365 });
    expect([refused.status, reasonOf(refused)]).toEqual([400, 'invalid']);
    expect((refused.json as { error: { message: string } }).error.message).toMatch(/keepAllDays must be 14 to 3650/);
    expect((await call('PUT', `${B}/settings/history`, { keepAllDays: 90 })).status).toBe(400);
    expect((await call('PUT', `${B}/settings/history`, { keepAllDays: 90, dailyUntilDays: 365, extra: 1 })).status).toBe(400);
    expect((await ok('GET', `${B}/settings/history`)).tiers).toEqual({ keepAllDays: 90, dailyUntilDays: 365 });
    const changed = await ok('PUT', `${B}/settings/history`, { keepAllDays: 30, dailyUntilDays: 200 });
    expect(changed.tiers).toEqual({ keepAllDays: 30, dailyUntilDays: 200 });
    expect(changed.updatedAt).not.toBeNull();
    const events = listAudit(h.hub.hub.db).filter((row) => row.event === 'savesphere.settings-changed');
    expect(events).toHaveLength(1);
    expect(events[0]!.detail).toMatchObject({ setting: 'history.tiers', keepAllDays: 30, dailyUntilDays: 200 });
    await ok('PUT', `${B}/settings/history`, { keepAllDays: 90, dailyUntilDays: 365 });
  });

  it('drives the typed client end to end and exposes the reason of a refusal', async () => {
    const transport: HubTransport = {
      async request(req) {
        const headers: Record<string, string> = { ...req.headers, origin: `https://localhost:${h.hub.port}`, host: `localhost:${h.hub.port}`, cookie: `__Host-dude_session=${owner.cookie}`, 'x-dude-csrf': owner.csrf };
        if (req.body !== undefined) headers['content-type'] = 'application/json';
        const raw = await request(h.hub.port, h.hub.tls.certPem, req.path, { method: req.method, headers, ...(req.body === undefined ? {} : { body: JSON.stringify(req.body) }) });
        return { status: raw.status, headers: {}, body: raw.body === '' ? undefined : JSON.parse(raw.body) };
      },
    };
    const client = createHubClient(transport, { clientProtocol: 3, minHubProtocol: 1 });
    const note = await client.saveSphereCreateItem(undefined, { type: 'note', title: 'Typed history' });
    const author = replica();
    await client.saveSpherePushDocUpdates(undefined, note.id, author.edit((f) => { addParagraph(f, 'b1', 'typed one'); }).map(updateToBase64));
    const named = ss.docs.createSnapshot(note.id, 'named');
    await client.saveSpherePushDocUpdates(undefined, note.id, author.edit((f) => { addParagraph(f, 'b2', 'typed two'); }).map(updateToBase64));
    const list = await client.saveSphereListHistory(undefined, note.id, { limit: 10 });
    expect(list.versions.map((v) => v.id)).toContain(`doc.${named}`);
    expect((await client.saveSphereCompareVersions(undefined, note.id, `doc.${named}`, 'current')).added).toBe(1);
    const restored = await client.saveSphereRestoreVersion(undefined, note.id, `doc.${named}`);
    expect(restored.changed).toBe(true);
    expect((await client.saveSphereGetHistorySettings(undefined)).tiers.keepAllDays).toBe(90);
    expect((await client.saveSphereUpdateHistorySettings(undefined, { keepAllDays: 90, dailyUntilDays: 365 })).tiers.dailyUntilDays).toBe(365);
    const refusal = await client.saveSphereUpdateHistorySettings(undefined, { keepAllDays: 2, dailyUntilDays: 365 }).catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(HubApiError);
    expect((refusal as HubApiError).reason).toBe('invalid');
  });

  it('answers 409 unavailable to the owner when the Hub has no history service, and stays gated for everyone else', async () => {
    const bare = await startAuthHub({});
    try {
      const signed = await bare.signIn();
      const res = await bare.call('GET', `${B}/settings/history`, { cookie: signed.cookie, csrf: signed.csrf });
      expect([res.status, reasonOf(res)]).toEqual([409, 'unavailable']);
      expect((await bare.call('GET', `${B}/items/x/history`, { cookie: signed.cookie, csrf: signed.csrf })).status).toBe(409);
      expect((await bare.call('GET', `${B}/settings/history`, { noOrigin: true })).status).toBe(401);
    } finally {
      await bare.close();
    }
  });
});
