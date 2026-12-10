import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Value } from 'typebox/value';
import { SaveSphereBookmark, SaveSphereBookmarkView, SaveSphereLinkFetchSettings } from '@dude-devtools/contracts/hub';
import { recordBlob, addBlobRef } from '../blobs/registry.js';
import type { EnqueueInput } from '../queue/job-queue.js';
import type { ApiResult } from './auth-test-helpers.js';
import { startUploadHub } from './uploads-test-helpers.js';
import type { UploadHub } from './uploads-test-helpers.js';

/** The bookmark routes (32-SS3, Milestone 896): the owner's refetch and the link-fetch setting, over the real Hub, savesphere.db and capture service. The job itself is specced in `savesphere/capture/link-fetch-service.spec.ts`. */
const queued: EnqueueInput[] = [];
let hub: UploadHub;
beforeAll(async () => {
  hub = await startUploadHub({ saveSphere: true, linkFetch: { enqueue: (input) => { queued.push(input); return { id: `job-${queued.length}`, created: true }; } } });
});
afterAll(async () => { await hub.close(); });

let counter = 0;
const owner = (method: string, path: string, body?: unknown): Promise<ApiResult> => hub.call(method, path, { cookie: hub.owner.cookie, csrf: hub.owner.csrf, ...(body === undefined ? {} : { body }) });
const reasonOf = (res: ApiResult): unknown => (res.json as { error?: { reason?: string } }).error?.reason;
const capture = async (url: string): Promise<string> => {
  const res = await owner('POST', '/savesphere/captures', { idempotencyKey: `bk${Date.now().toString(36)}${(counter += 1).toString(36)}${'x'.repeat(10)}`, channel: 'quick', url });
  expect(res.status, res.raw.body).toBe(201);
  return res.json.itemId as string;
};

describe('POST /api/v1/savesphere/bookmarks/:id/refetch', () => {
  it('queues the job of a new bookmark at capture, and a refetch puts a finished one back to pending and queues it again', async () => {
    const id = await capture('https://example.com/refetch-one');
    expect(queued.at(-1)).toMatchObject({ kind: 'capture.fetch-metadata', payload: { itemId: id }, idempotencyKey: `capture.fetch-metadata:${id}` });
    hub.sdb.db.prepare("UPDATE bookmarks SET fetch_state = 'failed', fetch_error = 'timeout' WHERE item_id = ?").run(id);
    queued.length = 0;
    const res = await owner('POST', `/savesphere/bookmarks/${id}/refetch`);
    expect(res.status, res.raw.body).toBe(200);
    expect(Value.Check(SaveSphereBookmark, res.json)).toBe(true);
    expect(res.json).toMatchObject({ itemId: id, url: 'https://example.com/refetch-one', fetchState: 'pending', fetchError: null });
    expect(res.raw.headers['cache-control']).toBe('no-store');
    expect(queued).toMatchObject([{ kind: 'capture.fetch-metadata', payload: { itemId: id, manual: true }, priority: 1 }]);
  });

  it('answers 404 for an unknown, trashed or non-bookmark item', async () => {
    const note = await owner('POST', '/savesphere/captures', { idempotencyKey: `nt${Date.now().toString(36)}${'x'.repeat(12)}`, channel: 'quick', text: 'a note' });
    const trashed = await capture('https://example.com/refetch-trashed');
    expect((await owner('POST', `/savesphere/items/${trashed}/trash`)).status).toBe(200);
    for (const id of ['nope', note.json.itemId as string, trashed]) {
      const res = await owner('POST', `/savesphere/bookmarks/${id}/refetch`);
      expect([res.status, reasonOf(res)], id).toEqual([404, 'not-found']);
    }
  });

  it('needs the owner: no credential is 401', async () => {
    const id = await capture('https://example.com/refetch-anon');
    const res = await hub.call('POST', `/savesphere/bookmarks/${id}/refetch`, { noOrigin: true });
    expect(res.status).toBe(401);
  });
});

describe('GET and PUT /api/v1/savesphere/settings/link-fetch', () => {
  it('defaults to on, switches off and on, validates the body and audits the change', async () => {
    const initial = await owner('GET', '/savesphere/settings/link-fetch');
    expect(initial.status, initial.raw.body).toBe(200);
    expect(initial.json).toEqual({ metadata: true, updatedAt: null });
    const off = await owner('PUT', '/savesphere/settings/link-fetch', { metadata: false });
    expect(off.status, off.raw.body).toBe(200);
    expect(Value.Check(SaveSphereLinkFetchSettings, off.json)).toBe(true);
    expect(off.json.metadata).toBe(false);

    // With the switch off a new bookmark is skipped, and nothing is queued for it.
    queued.length = 0;
    const id = await capture('https://example.com/switched-off');
    expect(queued).toHaveLength(0);
    expect((await owner('POST', `/savesphere/bookmarks/${id}/refetch`)).json).toMatchObject({ fetchState: 'pending' });

    expect((await owner('PUT', '/savesphere/settings/link-fetch', { metadata: 'no' })).status).toBe(400);
    expect((await owner('PUT', '/savesphere/settings/link-fetch', {})).status).toBe(400);
    expect((await owner('PUT', '/savesphere/settings/link-fetch', { metadata: true, extra: 1 })).status).toBe(400);
    expect((await owner('PUT', '/savesphere/settings/link-fetch', { metadata: true })).json.metadata).toBe(true);
    const events = hub.hub.hub.db.prepare("SELECT detail_json FROM audit_events WHERE event = 'savesphere.settings-changed' ORDER BY seq").all() as Array<{ detail_json: string }>;
    expect(events.map((e) => JSON.parse(e.detail_json))).toEqual([
      expect.objectContaining({ setting: 'capture.link-fetch', metadata: false }), expect.objectContaining({ setting: 'capture.link-fetch', metadata: true }),
    ]);
  });

  it('needs the owner', async () => {
    expect((await hub.call('GET', '/savesphere/settings/link-fetch', { noOrigin: true })).status).toBe(401);
  });
});

describe('GET /api/v1/savesphere/bookmarks/:id (Milestone 899)', () => {
  const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const storeBlob = async (bytes: Uint8Array, ownerKind: 'bookmark' | 'derived-artifact', ownerId: string): Promise<string> => {
    const put = await hub.blobs.put(bytes);
    recordBlob(hub.sdb.db, { sha256: put.sha256, size: put.size, now: Date.now(), created: put.created });
    addBlobRef(hub.sdb.db, { sha256: put.sha256, ownerKind, ownerId, now: Date.now() });
    return put.sha256;
  };

  it('answers the bookmark with no snapshot yet, and 404 for an unknown, trashed or non-bookmark item', async () => {
    const id = await capture('https://example.com/view-none');
    const res = await owner('GET', `/savesphere/bookmarks/${id}`);
    expect(res.status, res.raw.body).toBe(200);
    expect(Value.Check(SaveSphereBookmarkView, res.json)).toBe(true);
    expect(res.json).toMatchObject({ bookmark: { itemId: id, url: 'https://example.com/view-none' }, snapshot: null, snapshotError: null });
    expect(res.raw.headers['cache-control']).toBe('no-store');
    const note = await owner('POST', '/savesphere/captures', { idempotencyKey: `vn${Date.now().toString(36)}${'x'.repeat(12)}`, channel: 'quick', text: 'a note' });
    expect((await owner('POST', `/savesphere/items/${id}/trash`)).status).toBe(200);
    for (const target of ['nope', note.json.itemId as string, id]) expect((await owner('GET', `/savesphere/bookmarks/${target}`)).status, target).toBe(404);
    expect((await hub.call('GET', `/savesphere/bookmarks/${id}`, { noOrigin: true })).status).toBe(401);
  });

  it('reads the readable-text snapshot (front matter parsed off), reports a failed attempt by its code, and serves the icon only as an image', async () => {
    const id = await capture('https://example.com/view-snapshot');
    const file = ['---', 'source: "https://example.com/view-snapshot"', 'snapshotAt: "2026-12-08T10:00:00.000Z"', 'title: "A <b> page"', 'site: "Example"', 'truncated: true', '---', '', '# Heading', '', 'Body text.'].join('\n');
    const sha = await storeBlob(Buffer.from(file, 'utf8'), 'derived-artifact', 'art-1');
    hub.sdb.db.prepare(
      "INSERT INTO derived_artifacts(id, item_id, kind, source_sha256, processor, processor_version, params_hash, state, error, output_sha256, output_size, created_at) VALUES('art-1', ?, 'readable-text', ?, 'readable-text', '1', '', 'ok', NULL, ?, ?, '2026-12-08T10:00:00.000Z')",
    ).run(id, 'c'.repeat(64), sha, file.length);
    const icon = await storeBlob(PNG, 'bookmark', id);
    const text = await storeBlob(Buffer.from('not an image at all, just text'), 'bookmark', id);
    hub.sdb.db.prepare('UPDATE bookmarks SET icon_sha256 = ?, image_sha256 = ?, fetch_state = ? WHERE item_id = ?').run(icon, text, 'done', id);

    const res = await owner('GET', `/savesphere/bookmarks/${id}`);
    expect(res.status, res.raw.body).toBe(200);
    expect(Value.Check(SaveSphereBookmarkView, res.json)).toBe(true);
    expect(res.json.snapshot).toEqual({ markdown: '# Heading\n\nBody text.', truncated: true, snapshotAt: '2026-12-08T10:00:00.000Z', title: 'A <b> page', byline: null, siteName: 'Example' });

    const image = await owner('GET', `/savesphere/blobs/${icon}`);
    expect(image.status, image.raw.body).toBe(200);
    expect(image.raw.headers['content-type']).toBe('image/png');
    // A blob the row names that is not a raster image is not served, and neither is one no attachment or bookmark holds.
    expect((await owner('GET', `/savesphere/blobs/${text}`)).status).toBe(404);
    expect((await owner('GET', `/savesphere/blobs/${'d'.repeat(64)}`)).status).toBe(404);

    hub.sdb.db.prepare("UPDATE derived_artifacts SET state = 'failed', error = 'no-article', output_sha256 = NULL WHERE id = 'art-1'").run();
    expect((await owner('GET', `/savesphere/bookmarks/${id}`)).json).toMatchObject({ snapshot: null, snapshotError: 'no-article' });
  });
});
