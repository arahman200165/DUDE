import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Value } from 'typebox/value';
import { SYNC_WIRE_CATEGORY_IDS, SaveSphereErrorEnvelope, SaveSphereInboxBulkResponse, SaveSphereInboxCount, SaveSphereInboxListResponse, SaveSphereInboxTriageResponse, wireCategoryFlags } from '@dude-devtools/contracts/hub';
import { enrolled, newDevice } from './device-test-helpers.js';
import type { ApiResult } from './auth-test-helpers.js';
import { startUploadHub } from './uploads-test-helpers.js';
import type { UploadHub } from './uploads-test-helpers.js';

/** The inbox routes (32-SS3, Milestone 898, PD-183, PD-199) over the real Hub, savesphere.db and capture service. The rules are specced in `savesphere/inbox-service.spec.ts`. */
const GENEROUS = { perMinute: 6_000_000, burst: 1_000_000 };
let hub: UploadHub;
beforeAll(async () => { hub = await startUploadHub({ saveSphere: true, rateLimit: { flood: GENEROUS, read: GENEROUS } }); });
afterAll(async () => { await hub.close(); });

let counter = 0;
const key = (): string => `in${Date.now().toString(36)}${(counter += 1).toString(36)}${'x'.repeat(10)}`;
const clock = (): { t: number } => hub.clock;
const owner = (method: string, path: string, body?: unknown): Promise<ApiResult> => hub.call(method, path, { cookie: hub.owner.cookie, csrf: hub.owner.csrf, ...(body === undefined ? {} : { body }) });
const reasonOf = (res: ApiResult): unknown => (res.json as { error?: { reason?: string } }).error?.reason;
const captureText = async (text: string, channel = 'quick'): Promise<string> => {
  clock().t += 1000;
  const res = await owner('POST', '/savesphere/captures', { idempotencyKey: key(), channel, text });
  expect(res.status, res.raw.body).toBe(201);
  return res.json.itemId as string;
};
const hubAudit = (event: string): Array<{ actor_kind: string; detail_json: string }> =>
  hub.hub.hub.db.prepare('SELECT actor_kind, detail_json FROM audit_events WHERE event = ? ORDER BY seq').all(event) as never;
const listIds = async (query = ''): Promise<string[]> => {
  const res = await owner('GET', `/savesphere/inbox${query}`);
  expect(res.status, res.raw.body).toBe(200);
  return (res.json.entries as Array<{ item: { id: string } }>).map((e) => e.item.id);
};

describe('GET /api/v1/savesphere/inbox and /count', () => {
  it('lists newest first with filters and paging, and counts for the badge', async () => {
    const a = await captureText('inbox route a', 'drop');
    const b = await captureText('inbox route b');
    const c = await captureText('inbox route c');
    const created = await owner('POST', '/savesphere/items', { type: 'note', title: 'made in the app' });
    expect(created.status).toBe(201);

    const all = await owner('GET', '/savesphere/inbox');
    expect(all.status, all.raw.body).toBe(200);
    expect(Value.Check(SaveSphereInboxListResponse, all.json), JSON.stringify(Value.Errors(SaveSphereInboxListResponse, all.json).slice?.(0, 1) ?? '')).toBe(true);
    expect(all.raw.headers['cache-control']).toBe('no-store');
    const ids = (all.json.entries as Array<{ item: { id: string } }>).map((e) => e.item.id);
    expect(ids.slice(0, 3)).toEqual([c, b, a]);
    expect(ids).not.toContain(created.json.id);
    expect(await listIds('?channel=drop')).toContain(a);
    expect(await listIds('?channel=drop')).not.toContain(b);
    expect(await listIds('?type=bookmark')).toEqual([]);

    const page = await owner('GET', '/savesphere/inbox?limit=2');
    expect(page.json.entries).toHaveLength(2);
    expect(page.json.nextCursor).toEqual(expect.any(String));
    const rest = await owner('GET', `/savesphere/inbox?limit=2&cursor=${encodeURIComponent(page.json.nextCursor as string)}`);
    expect((rest.json.entries as Array<{ item: { id: string } }>)[0]!.item.id).not.toBe(c);

    const count = await owner('GET', '/savesphere/inbox/count');
    expect(count.status).toBe(200);
    expect(Value.Check(SaveSphereInboxCount, count.json)).toBe(true);
    expect(count.json.total).toBeGreaterThanOrEqual(3);

    expect((await owner('GET', '/savesphere/inbox?tab=mine')).status).toBe(400);
    expect((await owner('GET', '/savesphere/inbox?from=nonsense')).status).toBe(400);
    expect(reasonOf(await owner('GET', '/savesphere/inbox?cursor=zzz'))).toBe('invalid');
  });

  it('is owner only: anonymous 401, a device token 403', async () => {
    expect((await hub.call('GET', '/savesphere/inbox', { noOrigin: true })).status).toBe(401);
    expect((await hub.call('GET', '/savesphere/inbox/count', { noOrigin: true })).status).toBe(401);
    expect((await hub.call('POST', '/savesphere/inbox/triage', { noOrigin: true, body: { itemIds: ['a'], action: 'done' } })).status).toBe(401);
    const sim = newDevice();
    const { token } = await enrolled(hub, hub.owner, sim);
    const flags = wireCategoryFlags({ ...Object.fromEntries(SYNC_WIRE_CATEGORY_IDS.map((id) => [id, false])), savesphere: true });
    await hub.call('PUT', '/sync/state', { bearer: token, noOrigin: true, body: { cursor: 0, pending: 0, quarantined: 0, conflicts: 0, stranded: 0, categories: flags, lastSyncAt: null } });
    for (const [method, path, body] of [['GET', '/savesphere/inbox'], ['GET', '/savesphere/inbox/count'], ['POST', '/savesphere/inbox/triage', { itemIds: ['a'], action: 'done' }], ['POST', '/savesphere/inbox/snooze', { itemIds: ['a'], until: null }]] as const) {
      const res = await hub.call(method, path, { bearer: token, noOrigin: true, ...(body === undefined ? {} : { body }) });
      expect([res.status, method, path]).toEqual([403, method, path]);
    }
  });
});

describe('triage routes', () => {
  it('triages one item and answers the item, and refuses with the usual errors', async () => {
    const id = await captureText('single triage');
    const done = await owner('POST', `/savesphere/inbox/items/${id}/triage`, { action: 'tag', tags: ['inbox-route'] });
    expect(done.status, done.raw.body).toBe(200);
    expect(Value.Check(SaveSphereInboxTriageResponse, done.json)).toBe(true);
    expect(done.json).toMatchObject({ status: 'applied', item: { id, tags: ['inbox-route'], inboxAt: null, inboxReason: null } });
    expect(done.raw.headers['cache-control']).toBe('no-store');
    expect(await listIds()).not.toContain(id);
    expect((await owner('POST', `/savesphere/inbox/items/${id}/triage`, { action: 'done' })).json.status).toBe('unchanged');

    const missing = await owner('POST', '/savesphere/inbox/items/nope/triage', { action: 'done' });
    expect([missing.status, reasonOf(missing)]).toEqual([404, 'not-found']);
    const noCollection = await owner('POST', `/savesphere/inbox/items/${id}/triage`, { action: 'file' });
    expect([noCollection.status, reasonOf(noCollection)]).toEqual([400, 'invalid']);
    expect((await owner('POST', `/savesphere/inbox/items/${id}/triage`, { action: 'explode' })).status).toBe(400);
    expect((await owner('POST', `/savesphere/inbox/items/${id}/triage`, { action: 'done', extra: 1 })).status).toBe(400);
    expect(Value.Check(SaveSphereErrorEnvelope, missing.json)).toBe(true);
  });

  it('triages in bulk with a result per item: a failed item does not fail the call, and one audit row per call carries counts only', async () => {
    const [a, b] = [await captureText('bulk one'), await captureText('bulk two')];
    const notebook = (await owner('POST', '/savesphere/collections', { name: 'Bulk target' })).json.id as string;
    const before = hubAudit('savesphere.inbox-triaged').length;
    const res = await owner('POST', '/savesphere/inbox/triage', { itemIds: [a, 'gone', b], action: 'file', collectionId: notebook });
    expect(res.status, res.raw.body).toBe(200);
    expect(Value.Check(SaveSphereInboxBulkResponse, res.json)).toBe(true);
    expect(res.json).toEqual({
      action: 'file', applied: 2, unchanged: 0, failed: 1,
      results: [{ itemId: a, status: 'applied' }, { itemId: 'gone', status: 'failed', reason: 'not-found' }, { itemId: b, status: 'applied' }],
    });
    expect(await listIds()).not.toContain(a);
    const events = hubAudit('savesphere.inbox-triaged');
    expect(events).toHaveLength(before + 1);
    expect(events.at(-1)).toMatchObject({ actor_kind: 'owner' });
    expect(JSON.parse(events.at(-1)!.detail_json)).toMatchObject({ action: 'file', requested: 3, applied: 2, unchanged: 0, failed: 1 });
    expect(events.at(-1)!.detail_json).not.toContain(a);

    expect((await owner('POST', '/savesphere/inbox/triage', { itemIds: [], action: 'done' })).status).toBe(400);
    expect((await owner('POST', '/savesphere/inbox/triage', { itemIds: [a, a], action: 'done' })).status).toBe(400);
    expect((await owner('POST', '/savesphere/inbox/triage', { itemIds: [a], action: 'file' })).status).toBe(400);
    expect((await owner('POST', '/savesphere/inbox/triage', { itemIds: [a], action: 'file', collectionId: 'nope' })).status).toBe(404);
    expect(hubAudit('savesphere.inbox-triaged')).toHaveLength(before + 1); // a refused request audits nothing
  });

  it('snoozes until a time and ends it, hides the item meanwhile and brings it back when time passes', async () => {
    const id = await captureText('snooze me');
    const until = new Date(clock().t + 3_600_000).toISOString();
    const snoozed = await owner('POST', '/savesphere/inbox/snooze', { itemIds: [id], until });
    expect(snoozed.status, snoozed.raw.body).toBe(200);
    expect(snoozed.json).toMatchObject({ action: 'snooze', applied: 1, results: [{ itemId: id, status: 'applied' }] });
    expect(await listIds()).not.toContain(id);
    expect(await listIds('?snoozed=only')).toEqual([id]);
    expect(await listIds('?snoozed=show')).toContain(id);
    const count = (await owner('GET', '/savesphere/inbox/count')).json;
    expect(count).toMatchObject({ snoozed: 1, nextWakeAt: until });

    clock().t += 3_600_000;
    expect(await listIds()).toContain(id);
    expect((await owner('POST', '/savesphere/inbox/snooze', { itemIds: [id], until: null })).json).toMatchObject({ action: 'unsnooze', applied: 1 });
    expect((await owner('POST', '/savesphere/inbox/snooze', { itemIds: [id], until: new Date(clock().t - 1000).toISOString() })).status).toBe(400);
    expect((await owner('POST', '/savesphere/inbox/snooze', { itemIds: [id], until: 'next week' })).status).toBe(400);
    expect((await owner('POST', '/savesphere/inbox/snooze', { itemIds: [id] })).status).toBe(400);
  });
});

describe('the typed client', () => {
  it('lists, counts, triages and snoozes through createHubClient', async () => {
    const client = hub.client();
    const id = await captureText('typed client');
    const page = await client.saveSphereInboxList(undefined as never, { tab: 'all', limit: 5 });
    expect(page.entries.map((e) => e.item.id)).toContain(id);
    expect((await client.saveSphereInboxCount(undefined as never)).total).toBeGreaterThan(0);
    expect((await client.saveSphereInboxSnooze(undefined as never, { itemIds: [id], until: new Date(clock().t + 60_000).toISOString() })).applied).toBe(1);
    expect((await client.saveSphereInboxSnooze(undefined as never, { itemIds: [id], until: null })).applied).toBe(1);
    expect((await client.saveSphereInboxTriageItem(undefined as never, id, { action: 'done' })).item.inboxAt).toBeNull();
    expect((await client.saveSphereInboxTriage(undefined as never, { itemIds: [id], action: 'return' })).applied).toBe(1);
  });
});

describe('a Hub whose SaveSphere store is not open', () => {
  it('answers the badge count with zeros (the sidebar asks on every page) and the list with 409 unavailable', async () => {
    const { startAuthHub } = await import('./auth-test-helpers.js');
    const h = await startAuthHub({});
    try {
      const s = await h.signIn();
      const count = await h.call('GET', '/savesphere/inbox/count', { cookie: s.cookie, csrf: s.csrf });
      expect(count.status).toBe(200);
      expect(Value.Check(SaveSphereInboxCount, count.json)).toBe(true);
      expect(count.json).toEqual({ total: 0, needsReview: 0, duplicates: 0, snoozed: 0, nextWakeAt: null });
      expect((await h.call('GET', '/savesphere/inbox', { cookie: s.cookie, csrf: s.csrf })).status).toBe(409);
      expect((await h.call('GET', '/savesphere/inbox/count', { noOrigin: true })).status).toBe(401);
    } finally { await h.close(); }
  });
});
