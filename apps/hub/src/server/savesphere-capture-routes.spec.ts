import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHubClient } from '@dude-devtools/api-client';
import type { HubClient, HubRequest, HubResponse, HubTransport } from '@dude-devtools/api-client';
import { ingestUploads, uploadFileResumable, bytesSource, webCryptoSha256 } from '@dude-devtools/api-client';
import { SYNC_WIRE_CATEGORY_IDS, wireCategoryFlags } from '@dude-devtools/contracts/hub';
import { createSession } from '../auth/sessions.js';
import { SAVESPHERE_CALLER_REFUSED_AUDIT_INTERVAL_MS } from './routes/savesphere-caller.js';
import { enrolled, newDevice } from './device-test-helpers.js';
import type { ApiResult } from './auth-test-helpers.js';
import { MIB, sha256Hex, startUploadHub } from './uploads-test-helpers.js';
import type { UploadHub } from './uploads-test-helpers.js';

/**
 * The capture routes, the widened upload principal and the extension-origin allowlist (32-SS3, Milestone 895, PD-184, PD-189, PD-199, PD-200) against the real Hub over a real
 * savesphere.db, document store, blob store and capture service. The capture rules themselves are specced in `savesphere/capture/capture-service.spec.ts`.
 */
const GENEROUS = { perMinute: 6_000_000, burst: 1_000_000 };
const EXT_A = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const EXT_B = 'moz-extension://0192f0f4-7b7a-4a3e-8e1a-4c1f9a6f2b11';
let hub: UploadHub;

beforeAll(async () => {
  // The clock is frozen, so the small buckets below never refill: `ingestToken` is tiny on purpose (the rate test) and `ingestUpload` is its own bucket.
  hub = await startUploadHub({ saveSphere: true, rateLimit: { flood: GENEROUS, read: GENEROUS, ingestToken: { perMinute: 60, burst: 40 }, ingestUpload: { perMinute: 600, burst: 400 }, ingestFailure: GENEROUS } });
});
afterAll(async () => { await hub.close(); });

let counter = 0;
const key = (): string => `k${Date.now().toString(36)}${(counter += 1).toString(36)}${'x'.repeat(10)}`;
const owner = (method: string, path: string, body?: unknown): Promise<ApiResult> => hub.call(method, path, { cookie: hub.owner.cookie, csrf: hub.owner.csrf, ...(body === undefined ? {} : { body }) });
const bearer = (token: string, method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<ApiResult> =>
  hub.call(method, path, { bearer: token, noOrigin: true, ...(body === undefined ? {} : { body }), ...(headers === undefined ? {} : { headers }) });
const reasonOf = (res: ApiResult): unknown => (res.json as { error?: { reason?: string } }).error?.reason;
const count = (sql: string, ...params: Array<string | number>): number => (hub.sdb.db.prepare(sql).get(...params) as { n: number }).n;
const hubAudit = (like: string): Array<{ event: string; actor_kind: string; actor_id: string | null; outcome: string; detail_json: string }> =>
  hub.hub.hub.db.prepare('SELECT event, actor_kind, actor_id, outcome, detail_json FROM audit_events WHERE event LIKE ? ORDER BY seq').all(like) as never;

async function mint(scopes: string[], label = 'capture'): Promise<{ secret: string; id: string }> {
  const res = await hub.call('POST', '/admin/ingest-tokens', { cookie: hub.owner.cookie, csrf: hub.owner.csrf, body: { label, scopes } });
  expect(res.status, res.raw.body).toBe(201);
  return { secret: res.json.secret as string, id: res.json.token.id as string };
}

interface Dev { id: string; token: string }
async function device(consent = true): Promise<Dev> {
  const sim = newDevice();
  const { token } = await enrolled(hub, hub.owner, sim);
  const dev = { id: sim.deviceId, token };
  if (consent) {
    const flags = wireCategoryFlags({ ...Object.fromEntries(SYNC_WIRE_CATEGORY_IDS.map((id) => [id, false])), savesphere: true });
    const res = await bearer(token, 'PUT', '/sync/state', { cursor: 0, pending: 0, quarantined: 0, conflicts: 0, stranded: 0, categories: flags, lastSyncAt: null });
    expect(res.status, res.raw.body).toBe(200);
  }
  return dev;
}

/** One completed upload by whichever principal `who` is: the owner session, a device token, or an ingest token. */
async function uploaded(who: { owner: true } | { device: Dev } | { ingest: string }, payload: Uint8Array, meta: { name?: string; mime?: string } = {}): Promise<string> {
  const base = 'ingest' in who ? 'ingest/uploads' : 'uploads';
  const call = (method: string, path: string, body?: unknown): Promise<ApiResult> =>
    'owner' in who ? owner(method, path, body) : bearer('device' in who ? who.device.token : who.ingest, method, path, body);
  const created = await call('POST', `/${base}`, { size: payload.length, chunkSize: MIB, ...meta });
  expect(created.status, created.raw.body).toBe(201);
  const id = created.json.uploadId as string;
  const put = await hub.put(id, 0, payload, { base, ...('owner' in who ? {} : { who: { bearer: 'device' in who ? who.device.token : who.ingest } }) });
  expect(put.status, put.body).toBe(200);
  const done = await call('POST', `/${base}/${id}/complete`);
  expect(done.status, done.raw.body).toBe(200);
  return id;
}

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

describe('POST /api/v1/savesphere/captures: the owner session', () => {
  it('answers 201 the first time and 200 with duplicate:true for a replay of the same key, with the same item', async () => {
    const k = key();
    const first = await owner('POST', '/savesphere/captures', { idempotencyKey: k, channel: 'quick', text: 'Remember the milk', title: 'Milk' });
    expect(first.status, first.raw.body).toBe(201);
    expect(first.json).toEqual({ itemId: expect.any(String), key: k, channel: 'quick', outcome: 'created', duplicate: false });
    expect(first.raw.headers['cache-control']).toBe('no-store');
    const replay = await owner('POST', '/savesphere/captures', { idempotencyKey: k, channel: 'quick', text: 'a different text' });
    expect(replay.status).toBe(200);
    expect(replay.json).toEqual({ itemId: first.json.itemId, key: k, channel: 'quick', outcome: 'created', duplicate: true });
    expect(count('SELECT COUNT(*) AS n FROM items WHERE id = ?', first.json.itemId)).toBe(1);
  });

  it('makes a bookmark from a URL, lists it under type=bookmark and returns the inbox fields', async () => {
    const created = await owner('POST', '/savesphere/captures', { idempotencyKey: key(), channel: 'bookmarklet', url: `https://example.com/${key()}`, title: 'A page' });
    expect(created.status, created.raw.body).toBe(201);
    const item = await owner('GET', `/savesphere/items/${created.json.itemId}`);
    expect(item.status).toBe(200);
    expect(item.json).toMatchObject({ type: 'bookmark', title: 'A page', inboxReason: 'capture', snoozedUntil: null });
    expect(typeof item.json.inboxAt).toBe('string');
    const listed = await owner('GET', '/savesphere/items?type=bookmark&limit=200');
    expect(listed.status, listed.raw.body).toBe(200);
    expect(listed.json.items.map((i: { id: string }) => i.id)).toContain(created.json.itemId);
    // Search covers bookmarks since Milestone 896 (a bookmark is found by its title, its own notes and the readable text of its page).
    const found = await owner('GET', '/savesphere/search?q=page&type=bookmark');
    expect(found.status, found.raw.body).toBe(200);
    expect(found.json.results.map((r: { item: { id: string } }) => r.item.id)).toContain(created.json.itemId);
  });

  it('refuses a channel no HTTP caller may claim, an empty capture and a malformed body, each with a closed reason', async () => {
    const server = await owner('POST', '/savesphere/captures', { idempotencyKey: key(), channel: 'gmail', text: 'x' });
    expect([server.status, reasonOf(server)]).toEqual([400, 'invalid']);
    const ingestChannel = await owner('POST', '/savesphere/captures', { idempotencyKey: key(), channel: 'ingest', text: 'x' });
    expect([ingestChannel.status, reasonOf(ingestChannel)]).toEqual([400, 'invalid']);
    const empty = await owner('POST', '/savesphere/captures', { idempotencyKey: key(), channel: 'quick' });
    expect([empty.status, reasonOf(empty)]).toEqual([400, 'invalid']);
    expect((await owner('POST', '/savesphere/captures', { channel: 'quick', text: 'x' })).status).toBe(400);
    expect((await owner('POST', '/savesphere/captures', { idempotencyKey: key(), channel: 'quick', text: 'x', extra: 1 })).status).toBe(400);
    expect(count("SELECT COUNT(*) AS n FROM audit_outbox WHERE event = 'savesphere.capture-refused'") + hubAudit('savesphere.capture-refused').length).toBeGreaterThan(0);
  });

  it('passes a watched folder\'s version key through: a second capture is a new version of the same item (201, seen-again), another channel or a malformed key is a 400 invalid (Milestone 910)', async () => {
    const versionKey = `${Date.now().toString(16).padStart(16, '0')}${'e'.repeat(48)}`;
    const first = await owner('POST', '/savesphere/captures', { idempotencyKey: key(), channel: 'watch-folder', versionKey, text: 'Watched\n\nv1' });
    expect([first.status, first.json.outcome]).toEqual([201, 'created']);
    const second = await owner('POST', '/savesphere/captures', { idempotencyKey: key(), channel: 'watch-folder', versionKey, text: 'Watched\n\nv2' });
    expect([second.status, second.json.outcome, second.json.itemId, second.json.duplicate]).toEqual([201, 'seen-again', first.json.itemId, false]);
    expect(count('SELECT COUNT(*) AS n FROM capture_versions WHERE version_key = ?', versionKey)).toBe(1);
    const elsewhere = await owner('POST', '/savesphere/captures', { idempotencyKey: key(), channel: 'quick', versionKey, text: 'x' });
    expect([elsewhere.status, reasonOf(elsewhere)]).toEqual([400, 'invalid']);
    expect((await owner('POST', '/savesphere/captures', { idempotencyKey: key(), channel: 'watch-folder', versionKey: 'nope', text: 'x' })).status).toBe(400);
  });

  it('takes a 256 KiB text body (the scoped body limit, above the 64 KiB default) and refuses more than 256 KiB of bytes', async () => {
    const ok = await owner('POST', '/savesphere/captures', { idempotencyKey: key(), channel: 'quick', text: 'a'.repeat(256 * 1024) });
    expect(ok.status, ok.raw.body.slice(0, 200)).toBe(201);
    const tooBig = await owner('POST', '/savesphere/captures', { idempotencyKey: key(), channel: 'quick', text: 'é'.repeat(200 * 1024) });
    expect([tooBig.status, reasonOf(tooBig)]).toEqual([400, 'limit-exceeded']);
  });

  it('is gated: anonymous 401, an ingest token 401, a vault-less random bearer 401', async () => {
    const body = { idempotencyKey: key(), channel: 'quick', text: 'x' };
    expect((await hub.call('POST', '/savesphere/captures', { noOrigin: true, body })).status).toBe(401);
    const { secret } = await mint(['ingest:capture', 'ingest:upload']);
    expect((await bearer(secret, 'POST', '/savesphere/captures', body)).status).toBe(401);
    expect((await bearer(`dob_${'A'.repeat(43)}`, 'POST', '/savesphere/captures', body)).status).toBe(401);
    // The owner cookie needs its CSRF token like every mutation.
    expect((await hub.call('POST', '/savesphere/captures', { cookie: hub.owner.cookie, body })).status).toBe(403);
  });
});

describe('POST /api/v1/savesphere/captures: a device', () => {
  it('captures with the SaveSphere category (201, then a 200 replay), attributed to the device', async () => {
    const dev = await device();
    const k = key();
    const first = await bearer(dev.token, 'POST', '/savesphere/captures', { idempotencyKey: k, channel: 'share-android', text: 'shared from a phone', source: { deviceId: dev.id } });
    expect(first.status, first.raw.body).toBe(201);
    const replay = await bearer(dev.token, 'POST', '/savesphere/captures', { idempotencyKey: k, channel: 'share-android', text: 'shared from a phone' });
    expect([replay.status, replay.json.duplicate, replay.json.itemId]).toEqual([200, true, first.json.itemId]);
    const received = hubAudit('savesphere.capture-received').filter((row) => row.actor_id === dev.id);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ actor_kind: 'device', outcome: 'success' });
    expect(count('SELECT COUNT(*) AS n FROM change_feed WHERE device_id = ?', dev.id)).toBeGreaterThan(0);
  });

  it('refuses a device without the category with 403 category-disabled, audits it once, and lets it through after it turns the category on', async () => {
    const dev = await device(false);
    const body = { idempotencyKey: key(), channel: 'share-android', text: 'x' };
    const refused = await bearer(dev.token, 'POST', '/savesphere/captures', body);
    expect([refused.status, reasonOf(refused)]).toEqual([403, 'category-disabled']);
    expect((await bearer(dev.token, 'POST', '/savesphere/captures', body)).status).toBe(403);
    const rows = hubAudit('savesphere.capture-refused').filter((row) => row.actor_id === dev.id);
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.detail_json)).toEqual({ reason: 'category-disabled', surface: 'capture' });
    expect(rows[0]!.outcome).toBe('denied');
    expect(SAVESPHERE_CALLER_REFUSED_AUDIT_INTERVAL_MS).toBe(3600_000);
    expect(count('SELECT COUNT(*) AS n FROM capture_receipts WHERE key = ?', body.idempotencyKey)).toBe(0);
    const flags = wireCategoryFlags({ ...Object.fromEntries(SYNC_WIRE_CATEGORY_IDS.map((id) => [id, false])), savesphere: true });
    expect((await bearer(dev.token, 'PUT', '/sync/state', { cursor: 0, pending: 0, quarantined: 0, conflicts: 0, stranded: 0, categories: flags, lastSyncAt: null })).status).toBe(200);
    expect((await bearer(dev.token, 'POST', '/savesphere/captures', body)).status).toBe(201);
  });

  it('a device and the owner share one idempotency namespace (a retry may move between them)', async () => {
    const dev = await device();
    const k = key();
    const first = await bearer(dev.token, 'POST', '/savesphere/captures', { idempotencyKey: k, channel: 'quick', text: 'moved' });
    expect(first.status).toBe(201);
    const replay = await owner('POST', '/savesphere/captures', { idempotencyKey: k, channel: 'quick', text: 'moved' });
    expect([replay.status, replay.json.duplicate]).toEqual([200, true]);
  });

  it('an unknown device token is 401, and an owner bearer is served as the owner (never as a device)', async () => {
    const dev = await device();
    const body = { idempotencyKey: key(), channel: 'quick', text: 'x' };
    expect((await bearer(`ddt_${'A'.repeat(43)}`, 'POST', '/savesphere/captures', body)).status).toBe(401);
    const ownerBearer = createSession(hub.hub.hub.db, { ownerId: hub.ownerId, kind: 'bearer', deviceId: dev.id, now: hub.clock.t }).token;
    expect((await bearer(ownerBearer, 'POST', '/savesphere/captures', body)).status).toBe(201);
  });
});

describe('POST /api/v1/ingest/captures: an ingest token', () => {
  it('needs ingest:capture: 201 then a 200 replay with the token as the actor; a token without the scope is 403, the ping scope alone included', async () => {
    const { secret, id } = await mint(['ingest:capture']);
    const k = key();
    const first = await bearer(secret, 'POST', '/ingest/captures', { idempotencyKey: k, channel: 'ingest', text: 'from a script', url: 'https://example.com/ingest-1' });
    expect(first.status, first.raw.body).toBe(201);
    expect(first.json).toMatchObject({ key: k, channel: 'ingest', outcome: 'created', duplicate: false });
    expect(first.raw.headers['set-cookie']).toBeUndefined();
    expect(first.raw.headers['access-control-allow-origin']).toBeUndefined();
    const replay = await bearer(secret, 'POST', '/ingest/captures', { idempotencyKey: k, channel: 'ingest', text: 'from a script', url: 'https://example.com/ingest-1' });
    expect([replay.status, replay.json.duplicate, replay.json.itemId]).toEqual([200, true, first.json.itemId]);
    expect(hubAudit('savesphere.capture-received').some((row) => row.actor_kind === 'system' && row.actor_id === id)).toBe(true);

    const pingOnly = await mint(['ingest:ping']);
    const uploadOnly = await mint(['ingest:upload']);
    for (const other of [pingOnly.secret, uploadOnly.secret]) {
      const res = await bearer(other, 'POST', '/ingest/captures', { idempotencyKey: key(), channel: 'ingest', text: 'x' });
      expect(res.status).toBe(403);
    }
  });

  it('captures only as `ingest` (no server-side or interactive channel) and is token-only: an owner cookie, an owner bearer and a device token are 401', async () => {
    const { secret } = await mint(['ingest:capture']);
    for (const channel of ['quick', 'gmail', 'mail-forward', 'share-android']) {
      const res = await bearer(secret, 'POST', '/ingest/captures', { idempotencyKey: key(), channel, text: 'x' });
      expect([res.status, reasonOf(res)], channel).toEqual([400, 'invalid']);
    }
    const body = { idempotencyKey: key(), channel: 'ingest', text: 'x' };
    expect((await hub.call('POST', '/ingest/captures', { cookie: hub.owner.cookie, csrf: hub.owner.csrf, body })).status).toBe(401);
    const dev = await device();
    expect((await bearer(dev.token, 'POST', '/ingest/captures', body)).status).toBe(401);
    expect((await hub.call('POST', '/ingest/captures', { noOrigin: true, body })).status).toBe(401);
  });

  it('keeps each token\'s idempotency memory to itself: another token (or the owner) posting the same key makes its own item and never learns the first one', async () => {
    const a = await mint(['ingest:capture'], 'a');
    const b = await mint(['ingest:capture'], 'b');
    const k = key();
    const first = await bearer(a.secret, 'POST', '/ingest/captures', { idempotencyKey: k, channel: 'ingest', text: 'A\'s private capture one' });
    expect(first.status).toBe(201);
    const other = await bearer(b.secret, 'POST', '/ingest/captures', { idempotencyKey: k, channel: 'ingest', text: 'B\'s own capture two' });
    expect([other.status, other.json.duplicate]).toEqual([201, false]);
    expect(other.json.itemId).not.toBe(first.json.itemId);
    expect(other.json.key).toBe(k);
    expect((await bearer(b.secret, 'POST', '/ingest/captures', { idempotencyKey: k, channel: 'ingest', text: 'B\'s own capture two' })).json.itemId).toBe(other.json.itemId);
    // The owner's namespace is the plain one: the same key from the owner session is a fresh capture, not a replay of either token's.
    const ownerFirst = await owner('POST', '/savesphere/captures', { idempotencyKey: k, channel: 'quick', text: 'the owner\'s own capture three' });
    expect([ownerFirst.status, ownerFirst.json.duplicate]).toEqual([201, false]);
    expect(ownerFirst.json.itemId).not.toBe(first.json.itemId);
    // No receipt is stored under the plain key for an ingest token.
    expect(count('SELECT COUNT(*) AS n FROM capture_receipts WHERE key = ?', k)).toBe(1);
  });

  it('meters a token at its own bucket: the 41st capture of a burst of 40 is 429 with Retry-After, while its upload bucket is separate', async () => {
    const { secret } = await mint(['ingest:capture', 'ingest:upload']);
    const statuses: number[] = [];
    let last: ApiResult | undefined;
    for (let i = 0; i < 41; i += 1) {
      last = await bearer(secret, 'POST', '/ingest/captures', { idempotencyKey: key(), channel: 'ingest', text: `burst ${i}` });
      statuses.push(last.status);
    }
    expect(statuses.slice(0, 40).every((s) => s === 201)).toBe(true);
    expect(statuses[40]).toBe(429);
    expect(Number(last!.raw.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    // Uploads draw on the 600 per minute bucket, which the captures did not touch.
    const created = await bearer(secret, 'POST', '/ingest/uploads', { size: 3 });
    expect(created.status, created.raw.body).toBe(201);
  });
});

describe('uploads: the widened principal', () => {
  it('a device with the category uploads and captures its own file; without the category every upload route is 403', async () => {
    const dev = await device();
    const id = await uploaded({ device: dev }, bytes('device file'), { name: 'photo.txt', mime: 'text/plain' });
    const status = await bearer(dev.token, 'GET', `/uploads/${id}`);
    expect([status.status, status.json.state, status.json.name, status.json.mime]).toEqual([200, 'complete', 'photo.txt', 'text/plain']);
    const captured = await bearer(dev.token, 'POST', '/savesphere/captures', { idempotencyKey: key(), channel: 'share-android', files: [id] });
    expect(captured.status, captured.raw.body).toBe(201);
    const item = await owner('GET', `/savesphere/items/${captured.json.itemId}`);
    expect(item.json).toMatchObject({ type: 'file', title: 'photo.txt' });
    expect(hub.auditEvents('upload.')).toEqual(expect.arrayContaining(['upload.created', 'upload.completed']));
    expect(hubAudit('upload.created').some((row) => row.actor_kind === 'device' && row.actor_id === dev.id)).toBe(true);

    const off = await device(false);
    for (const [method, path, body] of [['POST', '/uploads', { size: 1 }], ['GET', `/uploads/${id}`, undefined], ['POST', `/uploads/${id}/complete`, undefined], ['DELETE', `/uploads/${id}`, undefined]] as const) {
      const res = await bearer(off.token, method, path, body);
      expect([res.status, reasonOf(res)], `${method} ${path}`).toEqual([403, 'category-disabled']);
    }
    const put = await hub.put(id, 0, bytes('x'), { who: { bearer: off.token } });
    expect(put.status).toBe(403);
  });

  it('an upload is consumable only by the principal that created it: every other principal gets 404, and a capture naming it is 404 and consumes nothing', async () => {
    const dev = await device();
    const other = await device();
    const { secret: ingest } = await mint(['ingest:capture', 'ingest:upload']);
    const ownerUpload = await uploaded({ owner: true }, bytes('owner file'));
    const devUpload = await uploaded({ device: dev }, bytes('device file two'));
    const ingestUpload = await uploaded({ ingest }, bytes('ingest file'), { name: 'from-script.txt' });

    // Reads: another principal sees a plain 404 (never a 403 oracle) on the status, the chunk PUT, complete and abort.
    expect((await bearer(other.token, 'GET', `/uploads/${devUpload}`)).status).toBe(404);
    expect((await owner('GET', `/uploads/${devUpload}`)).status).toBe(404);
    expect((await bearer(dev.token, 'GET', `/uploads/${ownerUpload}`)).status).toBe(404);
    expect((await owner('GET', `/uploads/${ingestUpload}`)).status).toBe(404);
    expect((await bearer(ingest, 'GET', `/ingest/uploads/${ownerUpload}`)).status).toBe(404);
    expect((await bearer(ingest, 'GET', `/ingest/uploads/${devUpload}`)).status).toBe(404);
    expect((await bearer(other.token, 'POST', `/uploads/${devUpload}/complete`)).status).toBe(404);
    expect((await bearer(other.token, 'DELETE', `/uploads/${devUpload}`)).status).toBe(404);
    expect((await hub.put(devUpload, 0, bytes('x'), { who: { bearer: other.token } })).status).toBe(404);
    expect((await hub.put(ownerUpload, 0, bytes('x'), { base: 'ingest/uploads', who: { bearer: ingest } })).status).toBe(404);
    // The ingest family's id space is the same table, but the ingest token still cannot touch a device upload, and the device family cannot touch an ingest one.
    expect((await bearer(dev.token, 'GET', `/uploads/${ingestUpload}`)).status).toBe(404);

    // Capture: naming another principal's completed upload is 404 and the owner's upload stays unattached.
    const stolen = await bearer(other.token, 'POST', '/savesphere/captures', { idempotencyKey: key(), channel: 'share-android', files: [devUpload] });
    expect([stolen.status, reasonOf(stolen)]).toEqual([404, 'not-found']);
    const viaIngest = await bearer(ingest, 'POST', '/ingest/captures', { idempotencyKey: key(), channel: 'ingest', files: [ownerUpload] });
    expect([viaIngest.status, reasonOf(viaIngest)]).toEqual([404, 'not-found']);
    expect(count('SELECT COUNT(*) AS n FROM uploads WHERE id = ? AND attached_at IS NOT NULL', ownerUpload)).toBe(0);
    expect(count('SELECT COUNT(*) AS n FROM uploads WHERE id = ? AND attached_at IS NOT NULL', devUpload)).toBe(0);
    // The principal that made it can.
    const own = await bearer(ingest, 'POST', '/ingest/captures', { idempotencyKey: key(), channel: 'ingest', files: [ingestUpload] });
    expect(own.status, own.raw.body).toBe(201);
    expect(await owner('GET', `/savesphere/items/${own.json.itemId}`)).toMatchObject({ json: { type: 'file', title: 'from-script.txt' } });
  });

  it('the ingest upload family needs ingest:upload (403 for a token without it), is token-only, and its audit rows name the token and never carry a credential', async () => {
    const { secret, id } = await mint(['ingest:upload']);
    const captureOnly = await mint(['ingest:capture']);
    expect((await bearer(captureOnly.secret, 'POST', '/ingest/uploads', { size: 1 })).status).toBe(403);
    expect((await hub.call('POST', '/ingest/uploads', { cookie: hub.owner.cookie, csrf: hub.owner.csrf, body: { size: 1 } })).status).toBe(401);
    expect((await hub.call('POST', '/ingest/uploads', { noOrigin: true, body: { size: 1 } })).status).toBe(401);
    const dev = await device();
    expect((await bearer(dev.token, 'POST', '/ingest/uploads', { size: 1 })).status).toBe(401);
    // An ingest token is still refused on the owner/device family.
    expect((await bearer(secret, 'POST', '/uploads', { size: 1 })).status).toBe(401);

    const uploadId = await uploaded({ ingest: secret }, bytes('abc'));
    const aborted = await bearer(secret, 'POST', '/ingest/uploads', { size: 5 });
    expect(aborted.status).toBe(201);
    expect((await bearer(secret, 'DELETE', `/ingest/uploads/${aborted.json.uploadId}`)).status).toBe(200);
    const rows = hubAudit('upload.%').filter((row) => row.actor_id === id);
    expect(rows.map((row) => row.event)).toEqual(expect.arrayContaining(['upload.created', 'upload.completed', 'upload.aborted']));
    expect(rows.every((row) => row.actor_kind === 'system')).toBe(true);
    const everything = JSON.stringify([hubAudit('savesphere.%'), hubAudit('upload.%'), hubAudit('ingest.%'), hub.sdb.db.prepare('SELECT * FROM audit_outbox').all()]);
    expect(everything).not.toContain(secret);
    expect(everything).not.toContain(sha256Hex(bytes(secret)));
    expect(everything).not.toContain(dev.token);
    expect(uploadId.length).toBeGreaterThan(0);
  });

  it('ingest chunk uploads draw on the upload bucket, not the capture bucket (the chunk route keeps its raw-stream parser)', async () => {
    const { secret } = await mint(['ingest:upload']);
    const payload = new Uint8Array(2 * MIB + 5).map((_, i) => i % 251);
    const created = await bearer(secret, 'POST', '/ingest/uploads', { size: payload.length, chunkSize: MIB, sha256: sha256Hex(payload) });
    expect(created.status).toBe(201);
    const id = created.json.uploadId as string;
    expect(created.json.chunkCount).toBe(3);
    for (let i = 0; i < 3; i += 1) {
      const res = await hub.put(id, i, payload.subarray(i * MIB, (i + 1) * MIB), { base: 'ingest/uploads', who: { bearer: secret } });
      expect(res.status, res.body).toBe(200);
    }
    const done = await bearer(secret, 'POST', `/ingest/uploads/${id}/complete`);
    expect([done.status, done.json.sha256]).toEqual([200, sha256Hex(payload)]);
    // A chunk with no Content-Length is still refused, as on the owner route.
    const chunked = await hub.put(id, 0, payload.subarray(0, 10), { base: 'ingest/uploads', who: { bearer: secret }, chunked: true });
    expect(chunked.status).toBe(411);
  });
});

describe('the typed client end to end', () => {
  const transportFor = (token: string | undefined): HubTransport => ({
    request: async (req: HubRequest): Promise<HubResponse> => {
      const headers = { ...(req.headers ?? {}) };
      if (req.rawBody !== undefined) {
        const match = /\/(ingest\/)?uploads\/([^/]+)\/chunks\/(\d+)$/.exec(req.path)!;
        const res = await hub.put(match[2]!, Number(match[3]), req.rawBody, { base: match[1] === undefined ? 'uploads' : 'ingest/uploads', who: { bearer: token! }, ...(headers['x-chunk-sha256'] === undefined ? { noHash: true } : { headers: { 'x-chunk-sha256': headers['x-chunk-sha256'] } }) });
        return { status: res.status, headers: {}, body: JSON.parse(res.body) as unknown };
      }
      const res = await hub.call(req.method, req.path.replace('/api/v1', ''), token === undefined
        ? { cookie: hub.owner.cookie, csrf: hub.owner.csrf, ...(req.body === undefined ? {} : { body: req.body }) }
        : { bearer: token, noOrigin: true, ...(req.body === undefined ? {} : { body: req.body }), ...(headers.authorization === undefined ? {} : {}) });
      return { status: res.status, headers: {}, body: res.json as unknown };
    },
  });
  const client = (token?: string): HubClient => createHubClient(transportFor(token), { clientProtocol: 1, minHubProtocol: 1 });

  it('captures as the owner, a device and an ingest token, uploads a file over the ingest family with uploadFileResumable, and manages the allowlist', async () => {
    const ownerResult = await client().saveSphereCapture(undefined, { idempotencyKey: key(), channel: 'quick', text: 'typed client' });
    expect(ownerResult).toMatchObject({ outcome: 'created', duplicate: false, channel: 'quick' });
    const dev = await device();
    expect(await client(dev.token).saveSphereCapture(dev.token, { idempotencyKey: key(), channel: 'share-android', text: 'typed device' })).toMatchObject({ outcome: 'created' });

    const { secret } = await mint(['ingest:capture', 'ingest:upload']);
    const c = client(secret);
    expect(await c.ingestCapture(secret, { idempotencyKey: key(), channel: 'ingest', text: 'typed ingest' })).toMatchObject({ channel: 'ingest', duplicate: false });
    const payload = bytes('uploaded through the typed ingest client');
    const blob = await uploadFileResumable(ingestUploads(c), bytesSource(payload), { auth: secret, name: 'typed.txt', mime: 'text/plain', sha256Hex: webCryptoSha256(globalThis.crypto.subtle), chunkSize: MIB });
    expect(blob.sha256).toBe(sha256Hex(payload));
    const captured = await c.ingestCapture(secret, { idempotencyKey: key(), channel: 'ingest', files: [blob.uploadId] });
    expect(captured.outcome).toBe('created');

    expect(await client().getIngestOrigins(undefined)).toEqual({ origins: expect.any(Array) });
    expect(await client().setIngestOrigins(undefined, [EXT_B, EXT_A])).toEqual({ origins: [EXT_A, EXT_B].sort() });
    expect((await client().getIngestOrigins(undefined)).origins).toEqual([EXT_A, EXT_B].sort());
    await client().setIngestOrigins(undefined, []);
  });
});

describe('the extension-origin allowlist (PD-189)', () => {
  const setOrigins = (origins: unknown): Promise<ApiResult> => owner('PUT', '/admin/ingest-origins', { origins });
  const extension = (origin: string, extra: Record<string, string> = {}): Record<string, string> => ({ origin, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors', ...extra });

  it('is owner only: get and put need the owner, a device token is 403, an ingest token and anonymous are 401', async () => {
    expect((await owner('GET', '/admin/ingest-origins')).json).toEqual({ origins: [] });
    const { secret } = await mint(['ingest:capture']);
    const dev = await device();
    expect((await bearer(secret, 'GET', '/admin/ingest-origins')).status).toBe(401);
    expect((await bearer(dev.token, 'GET', '/admin/ingest-origins')).status).toBe(403);
    expect((await bearer(dev.token, 'PUT', '/admin/ingest-origins', { origins: [EXT_A] })).status).toBe(403);
    expect((await hub.call('PUT', '/admin/ingest-origins', { noOrigin: true, body: { origins: [] } })).status).toBe(401);
    expect((await hub.call('PUT', '/admin/ingest-origins', { cookie: hub.owner.cookie, body: { origins: [] } })).status).toBe(403);
  });

  it('accepts only exact extension origins: no wildcard, web origin, path, port, duplicate or more than 25', async () => {
    for (const bad of ['*', 'https://example.com', 'chrome-extension://*', `${EXT_A}/`, `${EXT_A}:80`, 'chrome-extension://short', 'moz-extension://not-a-uuid', EXT_A.toUpperCase(), 'http://localhost']) {
      expect((await setOrigins([bad])).status, bad).toBe(400);
    }
    expect((await setOrigins([EXT_A, EXT_A])).status).toBe(400);
    expect((await setOrigins(Array.from({ length: 26 }, (_, i) => `chrome-extension://${String.fromCharCode(97 + (i % 16)).repeat(31)}${String.fromCharCode(97 + Math.floor(i / 16))}`))).status).toBe(400);
    expect((await owner('PUT', '/admin/ingest-origins', { origins: [], extra: 1 })).status).toBe(400);
  });

  it('stores the list, audits savesphere.ingest-origin-changed with counts only, and answers the same list back', async () => {
    const before = hubAudit('savesphere.ingest-origin-changed').length;
    const res = await setOrigins([EXT_B, EXT_A]);
    expect([res.status, res.json]).toEqual([200, { origins: [EXT_A, EXT_B].sort() }]);
    expect((await owner('GET', '/admin/ingest-origins')).json).toEqual({ origins: [EXT_A, EXT_B].sort() });
    const rows = hubAudit('savesphere.ingest-origin-changed');
    expect(rows).toHaveLength(before + 1);
    expect(JSON.parse(rows.at(-1)!.detail_json)).toMatchObject({ count: 2, added: 2, removed: 0 });
    expect(rows.at(-1)).toMatchObject({ actor_kind: 'owner', actor_id: hub.ownerId, outcome: 'success' });
    expect(rows.at(-1)!.detail_json).not.toContain('extension://');
    expect((await setOrigins([EXT_A])).status).toBe(200);
    expect(JSON.parse(hubAudit('savesphere.ingest-origin-changed').at(-1)!.detail_json)).toMatchObject({ count: 1, added: 0, removed: 1 });
    expect((await setOrigins([EXT_A, EXT_B])).status).toBe(200);
  });

  it('lifts the cross-site bearer refusal for an allowlisted origin on an ingest route only, and answers CORS with that exact origin and no credentials mode', async () => {
    const { secret } = await mint(['ingest:capture']);
    const body = (): Record<string, unknown> => ({ idempotencyKey: key(), channel: 'ingest', text: 'from an extension' });
    const allowed = await bearer(secret, 'POST', '/ingest/captures', body(), extension(EXT_A));
    expect(allowed.status, allowed.raw.body).toBe(201);
    expect(allowed.raw.headers['access-control-allow-origin']).toBe(EXT_A);
    expect(allowed.raw.headers['access-control-allow-credentials']).toBeUndefined();
    expect(String(allowed.raw.headers.vary)).toContain('Origin');
    expect(allowed.raw.headers['set-cookie']).toBeUndefined();
    const second = await bearer(secret, 'POST', '/ingest/captures', body(), extension(EXT_B));
    expect(second.status).toBe(201);
    expect(second.raw.headers['access-control-allow-origin']).toBe(EXT_B);
    // A 401 from an allowed origin carries the header too (the extension can read the refusal); a 429 is read through Retry-After.
    const refused = await bearer(`dit_${'B'.repeat(43)}`, 'POST', '/ingest/captures', body(), extension(EXT_A));
    expect(refused.status).toBe(401);
    expect(refused.raw.headers['access-control-allow-origin']).toBe(EXT_A);
  });

  it('keeps refusing everything else: a foreign or lookalike origin, a web origin, a non-ingest route, a device or owner bearer, and a cookie', async () => {
    const { secret } = await mint(['ingest:capture', 'ingest:upload']);
    const post = (token: string, path: string, origin: string, extra: Record<string, string> = {}): Promise<ApiResult> =>
      bearer(token, 'POST', path, { idempotencyKey: key(), channel: path.includes('ingest') ? 'ingest' : 'quick', text: 'x' }, extension(origin, extra));
    for (const origin of ['chrome-extension://zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz', `${EXT_A}a`, 'https://evil.example', 'moz-extension://0192f0f4-7b7a-4a3e-8e1a-4c1f9a6f2b99', EXT_A.toUpperCase()]) {
      const res = await post(secret, '/ingest/captures', origin);
      expect([res.status, res.raw.headers['access-control-allow-origin']], origin).toEqual([403, undefined]);
    }
    // The allowlist has no effect outside the ingest namespace, and never for a credential other than an ingest token.
    const dev = await device();
    expect((await post(dev.token, '/savesphere/captures', EXT_A)).status).toBe(403);
    expect((await post(dev.token, '/ingest/captures', EXT_A)).status).toBe(403);
    const ownerBearer = createSession(hub.hub.hub.db, { ownerId: hub.ownerId, kind: 'bearer', deviceId: dev.id, now: hub.clock.t }).token;
    expect((await post(ownerBearer, '/savesphere/captures', EXT_A)).status).toBe(403);
    expect((await post(secret, '/savesphere/captures', EXT_A)).status).toBe(403);
    // The owner cookie never crosses sites, listed origin or not.
    const cookie = await hub.call('POST', '/savesphere/captures', { cookie: hub.owner.cookie, csrf: hub.owner.csrf, body: { idempotencyKey: key(), channel: 'quick', text: 'x' }, headers: extension(EXT_A) });
    expect(cookie.status).toBe(403);
    // A browser navigation with a bearer is refused even from a listed origin; only a CORS fetch is lifted.
    const navigate = await bearer(secret, 'POST', '/ingest/captures', { idempotencyKey: key(), channel: 'ingest', text: 'x' }, { origin: EXT_A, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' });
    expect(navigate.status).toBe(403);
    // A request with no Origin (a script, a shortcut) is unaffected either way.
    expect((await bearer(secret, 'POST', '/ingest/captures', { idempotencyKey: key(), channel: 'ingest', text: 'plain script' })).status).toBe(201);
  });

  it('answers a preflight for a listed origin with that origin, and refuses every other origin with no CORS header', async () => {
    const pre = (path: string, origin: string): Promise<ApiResult> =>
      hub.call('OPTIONS', path, { noOrigin: true, headers: { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization,content-type' } });
    for (const path of ['/ingest/captures', '/ingest/uploads', '/ingest/ping']) {
      const ok = await pre(path, EXT_A);
      expect(ok.status, path).toBe(204);
      expect(ok.raw.headers['access-control-allow-origin']).toBe(EXT_A);
      expect(ok.raw.headers['access-control-allow-credentials']).toBeUndefined();
      expect(String(ok.raw.headers['access-control-allow-headers'])).toMatch(/authorization/i);
      expect(ok.raw.headers['access-control-allow-origin']).not.toBe('*');
    }
    for (const origin of ['https://evil.example', 'chrome-extension://zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz', `${EXT_A}a`]) {
      const no = await pre('/ingest/captures', origin);
      expect([no.status, no.raw.headers['access-control-allow-origin']], origin).toEqual([403, undefined]);
    }
    // No CORS anywhere else.
    const elsewhere = await pre('/savesphere/captures', EXT_A);
    expect(elsewhere.raw.headers['access-control-allow-origin']).toBeUndefined();
    // Once the owner empties the list, even the formerly listed origin is refused.
    expect((await owner('PUT', '/admin/ingest-origins', { origins: [] })).status).toBe(200);
    const gone = await pre('/ingest/captures', EXT_A);
    expect([gone.status, gone.raw.headers['access-control-allow-origin']]).toEqual([403, undefined]);
    const { secret } = await mint(['ingest:capture']);
    const refused = await bearer(secret, 'POST', '/ingest/captures', { idempotencyKey: key(), channel: 'ingest', text: 'x' }, extension(EXT_A));
    expect(refused.status).toBe(403);
  });
});

describe('old tokens and the scope list', () => {
  it('a token minted with ingest:ping alone never gains a capture or upload scope', async () => {
    const { secret } = await mint(['ingest:ping']);
    expect((await bearer(secret, 'GET', '/ingest/ping')).json.scopes).toEqual(['ingest:ping']);
    expect((await bearer(secret, 'POST', '/ingest/captures', { idempotencyKey: key(), channel: 'ingest', text: 'x' })).status).toBe(403);
    expect((await bearer(secret, 'POST', '/ingest/uploads', { size: 1 })).status).toBe(403);
    // Minting a token with an unknown scope is refused at the schema.
    const bad = await hub.call('POST', '/admin/ingest-tokens', { cookie: hub.owner.cookie, csrf: hub.owner.csrf, body: { label: 'x', scopes: ['ingest:capture', 'ingest:admin'] } });
    expect(bad.status).toBe(400);
  });
});
