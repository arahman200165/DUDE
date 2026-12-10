import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Value } from 'typebox/value';
import { createHubClient, HubApiError } from '@dude-devtools/api-client';
import type { HubTransport } from '@dude-devtools/api-client';
import { SaveSphereErrorEnvelope, SaveSphereSearchResponse } from '@dude-devtools/contracts/hub';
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
 * `GET /api/v1/savesphere/search` (32-SS2, Milestone 869) against the real Hub over a real savesphere.db: credentials, validation, structured highlights, the
 * filters, the trash, and the typed client. The ranking and the index maintenance are specced in `savesphere/search-service.spec.ts`.
 */
const B = '/savesphere';

describe('SaveSphere search route', () => {
  let h: AuthHub;
  let owner: Signed;
  let sdb: SaveSphereDb;
  let ss: HubSaveSphere;
  let bearer: string;

  beforeAll(async () => {
    const root = tempDir('hub-savesphere-search-');
    const opened = openSaveSphereDb(ensureLayout(root));
    if (opened.status !== 'ready') throw new Error('savesphere.db not ready');
    sdb = opened.store;
    ss = createHubSaveSphere({ db: sdb.db, hubDb: () => h.hub.hub.db, auditWriter: (input) => audit(h.hub.hub.db, input) });
    h = await startAuthHub({ dataRoot: root, saveSphereDocs: { store: ss.docs }, saveSphereNotes: { services: ss.notes } });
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
  const search = (query: string): Promise<any> => ok('GET', `${B}/search?${query}`);
  const newNote = (title: string, extra: Record<string, unknown> = {}): Promise<any> => ok('POST', `${B}/items`, { type: 'note', title, ...extra }, 201);
  /** Pushes a body the way an editor does and lets the materializer write the passages. */
  async function body(itemId: string, ...paragraphs: string[]): Promise<void> {
    const author = replica();
    await ok('POST', `${B}/items/${itemId}/doc/updates`, { updates: author.edit((f) => paragraphs.forEach((text, i) => addParagraph(f, `p${i}`, text))).map((u) => ({ update: updateToBase64(u) })) });
    ss.docs.materializer.flush();
  }

  it('is owner only: anonymous and a device token are refused, the owner cookie and the owner bearer are served', async () => {
    const device = (await enrolled(h, owner)).token;
    const anonymous = await h.call('GET', `${B}/search?q=x`, { noOrigin: true });
    expect(anonymous.status).toBe(401);
    expect(Value.Check(SaveSphereErrorEnvelope, anonymous.json)).toBe(true);
    expect((await h.call('GET', `${B}/search?q=x`, { bearer: device, noOrigin: true })).status).toBe(403);
    expect((await h.call('GET', `${B}/search?q=x`, { bearer, noOrigin: true })).status).toBe(200);
    expect((await call('GET', `${B}/search?q=x`)).status).toBe(200);
  });

  it('finds a note by body and title, returns schema-valid structured highlights and writes no audit row for the read', async () => {
    const note = await newNote('Lighthouse keeping');
    await body(note.id, 'The lamp room of the lighthouse is cleaned every morning.', '<img src=x onerror=alert(1)> storm warnings');
    const before = listAudit(h.hub.hub.db).length;
    const page = await search('q=lighthouse');
    expect(Value.Check(SaveSphereSearchResponse, page)).toBe(true);
    expect(page.nextOffset).toBeNull();
    const hit = page.results.find((r: any) => r.item.id === note.id);
    expect(hit.item.title).toBe('Lighthouse keeping');
    expect(hit.titleRanges.map((r: any) => hit.item.title.slice(r.start, r.end))).toEqual(['Lighthouse']);
    expect(hit.snippet.blockId).toBe('p0');
    expect(hit.snippet.ranges.map((r: any) => hit.snippet.text.slice(r.start, r.end))).toEqual(['lighthouse']);

    const html = (await search('q=storm')).results[0];
    expect(html.snippet.text).toContain('<img src=x onerror=alert(1)>'); // plain text, never markup: a client renders it as text
    expect(JSON.stringify(html)).not.toMatch(/<mark|<em|[\u0002\u0003]/);
    expect(listAudit(h.hub.hub.db).length).toBe(before);
    const res = await call('GET', `${B}/search?q=lighthouse`);
    expect(res.raw.headers['cache-control']).toBe('no-store');
  });

  it('treats the query as plain text, answers an unsearchable one with an empty page and refuses malformed parameters', async () => {
    await newNote('AND OR NOT near');
    expect((await search('q=' + encodeURIComponent('title:"unclosed AND* -x'))).results).toEqual([]);
    expect((await search('q=' + encodeURIComponent('*-+()^:'))).results).toEqual([]);
    expect((await search('q=' + encodeURIComponent('near not'))).results.length).toBeGreaterThan(0);
    for (const bad of ['', 'q=', `q=${'x'.repeat(257)}`, 'q=a&limit=0', 'q=a&limit=abc', 'q=a&offset=-1', 'q=a&type=secure-note', 'q=a&trashed=maybe', 'q=a&dateField=due', 'q=a&surprise=1']) {
      const res = await call('GET', `${B}/search${bad === '' ? '' : bad.startsWith('q=') ? `?${bad}` : `?${bad}`}`);
      expect(res.status, bad).toBe(400);
      expect(Value.Check(SaveSphereErrorEnvelope, res.json), bad).toBe(true);
    }
    for (const bad of ['from=nonsense', 'from=2026-12-01&to=2026-01-01', 'offset=501']) {
      const res = await call('GET', `${B}/search?q=a&${bad}`);
      expect([res.status, res.json.error.reason], bad).toEqual([400, 'invalid']);
    }
  });

  it('filters by type, tag, collection and date, pages by offset and hides the trash until asked', async () => {
    const tag = `s${Date.now()}`;
    const word = `zyx${Date.now()}`;
    const a = await newNote(`${word} first`, { tags: [tag] });
    const b = await newNote(`${word} second`);
    const file = await ok('POST', `${B}/items`, { type: 'file', title: `${word} scan` }, 201).catch(() => null);
    const book = await ok('POST', `${B}/collections`, { name: `Book ${word}` }, 201);
    await ok('PUT', `${B}/collections/${book.id}/items/${b.id}`);
    const all = (await search(`q=${word}&limit=50`)).results.map((r: any) => r.item.id);
    expect(all).toEqual(expect.arrayContaining([a.id, b.id]));
    expect((await search(`q=${word}&tag=${tag}`)).results.map((r: any) => r.item.id)).toEqual([a.id]);
    expect((await search(`q=${word}&collectionId=${book.id}`)).results.map((r: any) => r.item.id)).toEqual([b.id]);
    expect((await search(`q=${word}&type=note`)).results.every((r: any) => r.item.type === 'note')).toBe(true);
    expect(file === null || (await search(`q=${word}&type=file`)).results.every((r: any) => r.item.type === 'file')).toBe(true);
    expect((await search(`q=${word}&from=2999-01-01`)).results).toEqual([]);
    const first = await search(`q=${word}&limit=1`);
    expect(first.results).toHaveLength(1);
    expect(first.nextOffset).toBe(1);
    const second = await search(`q=${word}&limit=1&offset=${first.nextOffset}`);
    expect(second.results[0].item.id).not.toBe(first.results[0].item.id);

    await ok('POST', `${B}/items/${a.id}/trash`);
    expect((await search(`q=${word}`)).results.map((r: any) => r.item.id)).not.toContain(a.id);
    expect((await search(`q=${word}&trashed=true`)).results.map((r: any) => r.item.id)).toEqual([a.id]);
    await ok('POST', `${B}/items/${a.id}/restore`);
    expect((await search(`q=${word}`)).results.map((r: any) => r.item.id)).toContain(a.id);
    await ok('PATCH', `${B}/items/${a.id}`, { basedOnRevision: 3, patch: { title: 'renamed entirely' } });
    expect((await search(`q=${word}&tag=${tag}`)).results).toEqual([]);
    expect((await search('q=renamed')).results.map((r: any) => r.item.id)).toContain(a.id);
  });

  it('is served by the typed client, which validates the page and exposes a refusal', async () => {
    const transport: HubTransport = {
      async request(req) {
        const headers: Record<string, string> = { ...req.headers, origin: `https://localhost:${h.hub.port}`, host: `localhost:${h.hub.port}`, cookie: `__Host-dude_session=${owner.cookie}`, 'x-dude-csrf': owner.csrf };
        const raw = await request(h.hub.port, h.hub.tls.certPem, req.path, { method: req.method, headers });
        return { status: raw.status, headers: {}, body: raw.body === '' ? undefined : JSON.parse(raw.body) };
      },
    };
    const client = createHubClient(transport, { clientProtocol: 3, minHubProtocol: 1 });
    const note = await newNote('Typed search subject');
    await body(note.id, 'a passage about quokkas');
    const page = await client.saveSphereSearch(undefined, 'quokk', { type: 'note', limit: 5 });
    expect(page.results.map((r) => r.item.id)).toEqual([note.id]);
    expect(page.results[0]!.snippet?.ranges).toHaveLength(1);
    const refused = await client.saveSphereSearch(undefined, 'a', { offset: 9999 }).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(HubApiError);
    expect(refused).toMatchObject({ status: 400 });
  });
});
