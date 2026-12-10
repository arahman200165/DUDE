import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SYNC_WIRE_CATEGORY_IDS, wireCategoryFlags } from '@dude-devtools/contracts/hub';
import type { ApiResult } from './auth-test-helpers.js';
import { enrolled, newDevice } from './device-test-helpers.js';
import { MIB, sha256Hex, startUploadHub } from './uploads-test-helpers.js';
import type { UploadHub } from './uploads-test-helpers.js';

/**
 * Offline capture and duplicate-free replay, per channel (32-SS3, Milestone 904, PD-184, PD-185, PD-201): the Hub's half of "every channel captures offline and replays without duplicates".
 * Every client queues a capture locally, keeps ONE idempotency key per capture, and re-sends it (after a reconnect, after a lost receipt, after a crash between the file upload and the
 * capture post). This spec plays that client against the real Hub (real `savesphere.db`, blob store, upload service and routes) for each Track A channel with the credential that
 * channel really uses, and requires: exactly one item, one `captured` event and one `capture-received` audit row per key, 200 `duplicate: true` for every replay, a different key with
 * the same dedupe key (normalized URL, file SHA-256) creating NO item but one `seen-again` event and the inbox reason `duplicate`, and no orphan blob or dangling receipt.
 * What each client's own runner does with those answers is specced beside it (see the Milestone 904 matrix in `docs/delivery/PHASE32SS3_PLAN.md`).
 */
const GENEROUS = { perMinute: 6_000_000, burst: 1_000_000 };
let hub: UploadHub;

beforeAll(async () => {
  hub = await startUploadHub({ saveSphere: true, rateLimit: { flood: GENEROUS, read: GENEROUS, ingestToken: GENEROUS, ingestUpload: GENEROUS, ingestFailure: GENEROUS } });
});
afterAll(async () => { await hub.close(); });

type Who = { kind: 'owner' } | { kind: 'device'; id: string; token: string } | { kind: 'ingest'; token: string; id: string };

let counter = 0;
const key = (): string => `r${Date.now().toString(36)}${(counter += 1).toString(36)}${randomBytes(6).toString('hex')}`;
const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const count = (sql: string, ...params: Array<string | number>): number => (hub.sdb.db.prepare(sql).get(...params) as { n: number }).n;
const rows = <T>(sql: string, ...params: Array<string | number>): T[] => hub.sdb.db.prepare(sql).all(...params) as T[];
const hubAudit = (event: string): Array<{ detail_json: string; actor_kind: string; actor_id: string | null }> =>
  hub.hub.hub.db.prepare('SELECT detail_json, actor_kind, actor_id FROM audit_events WHERE event = ? ORDER BY seq').all(event) as never;

const call = (who: Who, method: string, path: string, body?: unknown): Promise<ApiResult> => (who.kind === 'owner'
  ? hub.call(method, path, { cookie: hub.owner.cookie, csrf: hub.owner.csrf, ...(body === undefined ? {} : { body }) })
  : hub.call(method, path, { bearer: who.token, noOrigin: true, ...(body === undefined ? {} : { body }) }));
const capturePath = (who: Who): string => (who.kind === 'ingest' ? '/ingest/captures' : '/savesphere/captures');
const uploadBase = (who: Who): string => (who.kind === 'ingest' ? 'ingest/uploads' : 'uploads');
const post = (who: Who, envelope: Record<string, unknown>): Promise<ApiResult> => call(who, 'POST', capturePath(who), envelope);
const owner = (method: string, path: string, body?: unknown): Promise<ApiResult> => call({ kind: 'owner' }, method, path, body);

async function newDeviceWho(): Promise<Who> {
  const sim = newDevice();
  const { token } = await enrolled(hub, hub.owner, sim);
  const flags = wireCategoryFlags({ ...Object.fromEntries(SYNC_WIRE_CATEGORY_IDS.map((id) => [id, false])), savesphere: true });
  const res = await hub.call('PUT', '/sync/state', { bearer: token, noOrigin: true, body: { cursor: 0, pending: 0, quarantined: 0, conflicts: 0, stranded: 0, categories: flags, lastSyncAt: null } });
  expect(res.status, res.raw.body).toBe(200);
  return { kind: 'device', id: sim.deviceId, token };
}

async function newIngestWho(): Promise<Who> {
  const res = await owner('POST', '/admin/ingest-tokens', { label: 'replay', scopes: ['ingest:capture', 'ingest:upload'] });
  expect(res.status, res.raw.body).toBe(201);
  return { kind: 'ingest', token: res.json.secret as string, id: res.json.token.id as string };
}

/** The client's file upload, in steps, so a spec can stop ("crash") between any two of them. */
const uploads = {
  async open(who: Who, size: number, meta: { name?: string; mime?: string; chunkSize?: number } = {}): Promise<string> {
    const res = await call(who, 'POST', `/${uploadBase(who)}`, { size, chunkSize: meta.chunkSize ?? MIB, ...(meta.name === undefined ? {} : { name: meta.name }), ...(meta.mime === undefined ? {} : { mime: meta.mime }) });
    expect(res.status, res.raw.body).toBe(201);
    return res.json.uploadId as string;
  },
  async chunk(who: Who, id: string, index: number, bytes: Uint8Array): Promise<void> {
    const res = await hub.put(id, index, bytes, { base: uploadBase(who), ...(who.kind === 'owner' ? {} : { who: { bearer: who.token } }) });
    expect(res.status, res.body).toBe(200);
  },
  async complete(who: Who, id: string): Promise<ApiResult> { return call(who, 'POST', `/${uploadBase(who)}/${id}/complete`); },
  async status(who: Who, id: string): Promise<ApiResult> { return call(who, 'GET', `/${uploadBase(who)}/${id}`); },
  /** A whole small file in one chunk. */
  async whole(who: Who, payload: Uint8Array, name: string): Promise<string> {
    const id = await uploads.open(who, payload.length, { name });
    await uploads.chunk(who, id, 0, payload);
    expect((await uploads.complete(who, id)).status).toBe(200);
    return id;
  },
};

/** The invariants that must hold after ANY replay: nothing dangling, nothing orphaned, every item born once. */
async function expectConsistent(): Promise<void> {
  // Every receipt names a live item; every captured item has exactly one `captured` event (and the events name items).
  expect(rows('SELECT r.key FROM capture_receipts r LEFT JOIN items i ON i.id = r.item_id WHERE i.id IS NULL')).toEqual([]);
  expect(rows('SELECT e.id FROM capture_events e LEFT JOIN items i ON i.id = e.item_id WHERE i.id IS NULL')).toEqual([]);
  // (This Hub holds nothing but captures, so every item must have been born by exactly one.)
  expect(rows("SELECT i.id FROM items i WHERE (SELECT COUNT(*) FROM capture_events e WHERE e.item_id = i.id AND e.kind = 'captured') <> 1")).toEqual([]);
  // Every blob in the store has a reference (no orphan), and every blob reference names a blob the registry knows.
  const blobs = await hub.blobs.list(undefined, 10_000);
  for (const { sha256 } of blobs) expect(count('SELECT COUNT(*) AS n FROM blob_refs WHERE blob_sha256 = ?', sha256), `orphan blob ${sha256.slice(0, 8)}`).toBeGreaterThan(0);
  // An attached upload has its attachment; an attachment's blob is stored.
  expect(rows('SELECT u.id FROM uploads u WHERE u.attached_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM attachments a WHERE a.blob_sha256 = u.blob_sha256)')).toEqual([]);
}

interface ChannelCase { label: string; channel: string; who: () => Promise<Who>; client: string }
let phoneDevice: Who;
let desktopDevice: Who;
let ingestWho: Who;
const CHANNELS: ChannelCase[] = [
  { label: 'quick (desktop Agent)', channel: 'quick', who: async () => desktopDevice, client: 'device-agent capture runtime' },
  { label: 'drop (desktop)', channel: 'drop', who: async () => desktopDevice, client: 'device-agent capture runtime' },
  { label: 'share-android', channel: 'share-android', who: async () => phoneDevice, client: 'Android queue runner and WorkManager worker' },
  { label: 'quick (Android note)', channel: 'quick', who: async () => phoneDevice, client: 'Android queue runner and WorkManager worker' },
  { label: 'share-pwa', channel: 'share-pwa', who: async () => ({ kind: 'owner' }), client: 'web queue runner' },
  { label: 'web capture box', channel: 'quick', who: async () => ({ kind: 'owner' }), client: 'web queue runner' },
  { label: 'ingest (token route)', channel: 'ingest', who: async () => ingestWho, client: 'script, shortcut or extension' },
  { label: 'bookmarklet', channel: 'bookmarklet', who: async () => ({ kind: 'owner' }), client: 'bookmarklet popup submitter' },
];

beforeAll(async () => {
  desktopDevice = await newDeviceWho();
  phoneDevice = await newDeviceWho();
  ingestWho = await newIngestWho();
});

describe.each(CHANNELS)('$label: offline capture and replay', (spec) => {
  const slug = spec.label.replace(/[^a-z]+/gi, '-').toLowerCase();

  it('a capture queued offline and sent after the reconnect: replays of the same key (a lost receipt, a second pass, a parallel retry) answer the first item and write nothing', async () => {
    const who = await spec.who();
    const before = { items: count('SELECT COUNT(*) AS n FROM items'), events: count('SELECT COUNT(*) AS n FROM capture_events'), receipts: count('SELECT COUNT(*) AS n FROM capture_receipts'), feed: count('SELECT COUNT(*) AS n FROM change_feed') };
    const queued = [
      { idempotencyKey: key(), channel: spec.channel, text: `queued note one ${slug}`, clientAt: '2026-02-28T22:00:00Z' },
      { idempotencyKey: key(), channel: spec.channel, url: `https://replay.example/${slug}/page-${key()}`, clientAt: '2026-02-28T22:01:00Z' },
      { idempotencyKey: key(), channel: spec.channel, text: `queued note two ${slug}`, url: `https://replay.example/${slug}/with-text-${key()}`, remark: 'saved offline' },
    ];
    // First pass: the Hub commits, the client never sees the answer (a lost receipt), so it keeps the entry and tries again.
    const firstAnswers: ApiResult[] = [];
    for (const envelope of queued) firstAnswers.push(await post(who, envelope));
    expect(firstAnswers.map((r) => r.status), firstAnswers.map((r) => r.raw.body).join(' ')).toEqual([201, 201, 201]);
    const itemIds = firstAnswers.map((r) => r.json.itemId as string);
    expect(new Set(itemIds).size).toBe(3);

    // Second pass in the same order, third pass in reverse and concurrently: each is a replay of the same key.
    const second = [];
    for (const envelope of queued) second.push(await post(who, envelope));
    const third = await Promise.all([...queued].reverse().map((envelope) => post(who, envelope)));
    for (const [index, replay] of [...second, ...third.reverse()].entries()) {
      const original = firstAnswers[index % 3]!;
      expect([replay.status, replay.json.duplicate, replay.json.itemId, replay.json.key, replay.json.outcome, replay.json.channel], `replay ${index}`)
        .toEqual([200, true, original.json.itemId, original.json.key, original.json.outcome, spec.channel]);
    }
    // A replay that arrives with different content is still the first answer (the key identifies the attempt).
    const changed = await post(who, { ...queued[0]!, text: 'a changed body', url: 'https://elsewhere.example/other' });
    expect([changed.status, changed.json.duplicate, changed.json.itemId]).toEqual([200, true, itemIds[0]]);

    expect(count('SELECT COUNT(*) AS n FROM items') - before.items).toBe(3);
    expect(count('SELECT COUNT(*) AS n FROM capture_events') - before.events).toBe(3);
    expect(count('SELECT COUNT(*) AS n FROM capture_receipts') - before.receipts).toBe(3);
    // Every replay was a read: only the three creations moved the change feed (item rows, document rows and bookmark rows), never a fourth item.
    expect(count('SELECT COUNT(*) AS n FROM change_feed WHERE seq > ? AND entity_kind = ?', before.feed, 'item')).toBe(3);
    for (const id of itemIds) {
      expect(rows<{ kind: string; channel: string }>('SELECT kind, channel FROM capture_events WHERE item_id = ?', id)).toEqual([{ kind: 'captured', channel: spec.channel }]);
      expect(hubAudit('savesphere.capture-received').filter((r) => r.detail_json.includes(id))).toHaveLength(1);
      expect(hubAudit('savesphere.capture-duplicate').filter((r) => r.detail_json.includes(id))).toHaveLength(0);
      const item = await owner('GET', `/savesphere/items/${id}`);
      expect(item.json).toMatchObject({ inboxReason: 'capture', trashedAt: null });
    }
    await expectConsistent();
  });

  it('a different key with the same normalized URL creates no item: one seen-again event, the original back in the inbox as a duplicate, and the repeat\'s own replays are no-ops', async () => {
    const who = await spec.who();
    const url = `https://replay.example/${slug}/article/${key()}?id=3`;
    const first = await post(who, { idempotencyKey: key(), channel: spec.channel, url, text: 'first thoughts' });
    expect(first.status, first.raw.body).toBe(201);
    const id = first.json.itemId as string;
    // The owner files it away, so the inbox is empty of it; a later capture of the same page must bring it back.
    const triaged = await owner('POST', `/savesphere/inbox/items/${id}/triage`, { action: 'done' });
    expect(triaged.status, triaged.raw.body).toBe(200);
    expect((await owner('GET', `/savesphere/items/${id}`)).json).toMatchObject({ inboxAt: null, inboxReason: null });
    hub.clock.t += 2000;
    const itemsBefore = count('SELECT COUNT(*) AS n FROM items');

    const secondEnvelope = { idempotencyKey: key(), channel: spec.channel, url: `${url}&utm_source=twitter#section`, text: 'second thoughts', remark: 'saw it again' };
    const second = await post(who, secondEnvelope);
    expect([second.status, second.json]).toEqual([201, { itemId: id, key: secondEnvelope.idempotencyKey, channel: spec.channel, outcome: 'seen-again', duplicate: false }]);
    expect(count('SELECT COUNT(*) AS n FROM items')).toBe(itemsBefore);
    expect(count('SELECT COUNT(*) AS n FROM bookmarks WHERE item_id = ?', id)).toBe(1);
    expect((await owner('GET', `/savesphere/items/${id}`)).json).toMatchObject({ inboxReason: 'duplicate', snoozedUntil: null, inboxAt: expect.any(String) });
    expect(rows<{ kind: string }>('SELECT kind FROM capture_events WHERE item_id = ?', id).map((r) => r.kind).sort()).toEqual(['captured', 'seen-again']);
    expect(hubAudit('savesphere.capture-duplicate').filter((r) => r.detail_json.includes(id))).toHaveLength(1);
    const inbox = await owner('GET', '/savesphere/inbox?limit=200');
    expect(inbox.json.entries.filter((entry: { item: { id: string } }) => entry.item.id === id)).toHaveLength(1);

    // The repeat's replays: the same answer, no second event, no second audit row, no second dated block.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const replay = await post(who, secondEnvelope);
      expect([replay.status, replay.json.duplicate, replay.json.itemId, replay.json.outcome]).toEqual([200, true, id, 'seen-again']);
    }
    expect(rows('SELECT id FROM capture_events WHERE item_id = ?', id)).toHaveLength(2);
    expect(hubAudit('savesphere.capture-duplicate').filter((r) => r.detail_json.includes(id))).toHaveLength(1);
    expect(count("SELECT COUNT(*) AS n FROM doc_blocks WHERE item_id = ? AND text LIKE '%Captured again%'", id)).toBe(1);
    await expectConsistent();
  });

  it('a file: a crash between the upload and the capture post reuses the finished upload, a replay is a no-op, and the same bytes under another key and upload create no item and no orphan blob', async () => {
    const who = await spec.who();
    const payload = text(`file bytes for ${slug} ${randomBytes(8).toString('hex')}`);
    const sha = sha256Hex(payload);
    const itemsBefore = count('SELECT COUNT(*) AS n FROM items');
    const k1 = key();

    // The client uploads and finishes the file, then the process dies before it posts the capture.
    const uploadId = await uploads.whole(who, payload, `${slug}.txt`);
    hub.restartService(); // the Hub restarts too: the session lives in savesphere.db and on disk
    const survived = await uploads.status(who, uploadId);
    expect([survived.status, survived.json.state, survived.json.name]).toEqual([200, 'complete', `${slug}.txt`]);
    expect(count('SELECT COUNT(*) AS n FROM items')).toBe(itemsBefore);

    // After the restart the client finds its queue entry, sees the upload id it kept, and posts the capture with the SAME key.
    const created = await post(who, { idempotencyKey: k1, channel: spec.channel, files: [uploadId] });
    expect(created.status, created.raw.body).toBe(201);
    const id = created.json.itemId as string;
    expect(rows('SELECT name FROM attachments WHERE item_id = ? AND blob_sha256 = ?', id, sha)).toHaveLength(1);
    // Its upload is consumed; a replay (the receipt was lost) neither fails on the consumed upload nor attaches anything twice.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const replay = await post(who, { idempotencyKey: k1, channel: spec.channel, files: [uploadId] });
      expect([replay.status, replay.json.duplicate, replay.json.itemId]).toEqual([200, true, id]);
    }
    expect(count('SELECT COUNT(*) AS n FROM attachments WHERE item_id = ?', id)).toBe(1);

    // The same bytes again, from a second capture with its own key and its own upload session: one item, one seen-again event, the second upload not adopted.
    hub.clock.t += 1000;
    const second = await uploads.whole(who, payload, `${slug}-again.txt`);
    const k2 = key();
    const repeat = await post(who, { idempotencyKey: k2, channel: spec.channel, files: [second] });
    expect([repeat.status, repeat.json.itemId, repeat.json.outcome, repeat.json.duplicate]).toEqual([201, id, 'seen-again', false]);
    expect((await post(who, { idempotencyKey: k2, channel: spec.channel, files: [second] })).json).toMatchObject({ duplicate: true, itemId: id, outcome: 'seen-again' });
    expect(count('SELECT COUNT(*) AS n FROM items')).toBe(itemsBefore + 1);
    expect(count('SELECT COUNT(*) AS n FROM attachments WHERE item_id = ?', id)).toBe(1);
    expect(rows<{ kind: string }>('SELECT kind FROM capture_events WHERE item_id = ?', id).map((r) => r.kind).sort()).toEqual(['captured', 'seen-again']);
    expect((await owner('GET', `/savesphere/items/${id}`)).json).toMatchObject({ inboxReason: 'duplicate' });
    expect(count('SELECT COUNT(*) AS n FROM uploads WHERE id = ? AND attached_at IS NULL', second)).toBe(1);
    // One blob for the bytes, however many sessions carried them.
    expect((await hub.blobs.list(undefined, 10_000)).filter((b) => b.sha256 === sha)).toHaveLength(1);
    await expectConsistent();
  });

  it('a large file killed in the middle of its upload: the same session resumes at the missing chunk, completes and is captured once', async () => {
    const who = await spec.who();
    const payload = new Uint8Array(MIB + 17).map((_, i) => (i * 7 + slug.length) % 251);
    const sha = sha256Hex(payload);
    const id = await uploads.open(who, payload.length, { name: `${slug}-big.bin`, chunkSize: MIB });
    await uploads.chunk(who, id, 0, payload.subarray(0, MIB));
    hub.restartService(); // killed with chunk 1 not yet sent
    const status = await uploads.status(who, id);
    expect([status.json.state, status.json.receivedChunks]).toEqual(['open', 1]);
    await uploads.chunk(who, id, 0, payload.subarray(0, MIB)); // the client does not know what arrived: it may send chunk 0 again, which is idempotent
    await uploads.chunk(who, id, 1, payload.subarray(MIB));
    expect((await uploads.complete(who, id)).status).toBe(200);
    const k = key();
    const captured = await post(who, { idempotencyKey: k, channel: spec.channel, files: [id] });
    expect(captured.status, captured.raw.body).toBe(201);
    expect((await post(who, { idempotencyKey: k, channel: spec.channel, files: [id] })).json).toMatchObject({ duplicate: true, itemId: captured.json.itemId });
    expect(rows<{ sha: string }>('SELECT blob_sha256 AS sha FROM attachments WHERE item_id = ?', captured.json.itemId as string)).toEqual([{ sha }]);
    await expectConsistent();
  });
});

describe('a queue held offline for days (the expiry of an unfinished client)', () => {
  it('a capture that names an upload the Hub has since expired is a 404 (the clients start the file over), never a dead end, and the key stays free', async () => {
    const who = desktopDevice;
    const payload = text(`finished but never posted ${randomBytes(6).toString('hex')}`);
    const uploadId = await uploads.whole(who, payload, 'late.txt');
    const k = key();
    const realNow = hub.clock.t;
    hub.clock.t += 25 * 3600_000; // the capture post kept failing for a day: the idle session expires
    try {
      const expired = await hub.service.expire();
      expect(expired.expired).toBeGreaterThanOrEqual(1);
    } finally {
      hub.clock.t = realNow; // (the device renews its token as it always does; the frozen clock stands in for that)
    }
    expect(count("SELECT COUNT(*) AS n FROM uploads WHERE id = ? AND state = 'expired'", uploadId)).toBe(1);
    const late = await post(who, { idempotencyKey: k, channel: 'quick', files: [uploadId] });
    expect([late.status, (late.json as { error?: { reason?: string } }).error?.reason], late.raw.body).toEqual([404, 'not-found']);
    expect(count('SELECT COUNT(*) AS n FROM capture_receipts WHERE key = ?', k)).toBe(0);
    // The client uploads the file again and re-posts with the SAME key: one item.
    const again = await uploads.whole(who, payload, 'late.txt');
    const retried = await post(who, { idempotencyKey: k, channel: 'quick', files: [again] });
    expect(retried.status, retried.raw.body).toBe(201);
    expect((await post(who, { idempotencyKey: k, channel: 'quick', files: [again] })).json).toMatchObject({ duplicate: true, itemId: retried.json.itemId });
    await expectConsistent();
  });

  it('the expiry job releases an unattached duplicate upload and leaves the original\'s blob reference alone: still no orphan, nothing collectable that is in use', async () => {
    const who = desktopDevice;
    const payload = text(`expiry keeps the original ${randomBytes(6).toString('hex')}`);
    const sha = sha256Hex(payload);
    const first = await post(who, { idempotencyKey: key(), channel: 'drop', files: [await uploads.whole(who, payload, 'o.txt')] });
    hub.clock.t += 1000;
    const dupeUpload = await uploads.whole(who, payload, 'o-again.txt');
    const repeat = await post(who, { idempotencyKey: key(), channel: 'drop', files: [dupeUpload] });
    expect([repeat.json.itemId, repeat.json.outcome]).toEqual([first.json.itemId, 'seen-again']);
    expect(rows<{ owner_kind: string }>('SELECT owner_kind FROM blob_refs WHERE blob_sha256 = ? ORDER BY owner_kind', sha).map((r) => r.owner_kind)).toEqual(['attachment', 'upload']);
    const realNow = hub.clock.t;
    hub.clock.t += 25 * 3600_000;
    try {
      const result = await hub.service.expire();
      expect(result.releasedRefs).toBeGreaterThanOrEqual(1);
    } finally {
      hub.clock.t = realNow;
    }
    expect(rows<{ owner_kind: string }>('SELECT owner_kind FROM blob_refs WHERE blob_sha256 = ?', sha).map((r) => r.owner_kind)).toEqual(['attachment']);
    expect(await hub.blobs.verify(sha)).toBe('ok');
    await expectConsistent();
  });
});

describe('credentials never mix namespaces by accident', () => {
  it('a device and the owner share one key namespace (a retry may move between them) while each ingest token keeps its own: the same key from another token is a fresh capture', async () => {
    const who = desktopDevice;
    const k = key();
    const asDevice = await post(who, { idempotencyKey: k, channel: 'quick', text: 'moved between credentials' });
    const asOwner = await post({ kind: 'owner' }, { idempotencyKey: k, channel: 'quick', text: 'moved between credentials' });
    expect([asDevice.status, asOwner.status, asOwner.json.duplicate, asOwner.json.itemId]).toEqual([201, 200, true, asDevice.json.itemId]);
    const tokenA = await newIngestWho();
    const tokenB = await newIngestWho();
    const ik = key();
    const a = await post(tokenA, { idempotencyKey: ik, channel: 'ingest', text: 'token a body' });
    const b = await post(tokenB, { idempotencyKey: ik, channel: 'ingest', text: 'token b body' });
    expect([a.status, b.status, b.json.duplicate]).toEqual([201, 201, false]);
    expect(b.json.itemId).not.toBe(a.json.itemId);
    expect((await post(tokenA, { idempotencyKey: ik, channel: 'ingest', text: 'token a body' })).json.itemId).toBe(a.json.itemId);
    await expectConsistent();
  });

  it('the Hub answered every capture above through ONE service: the audit rows are the closed capture events, with no content', () => {
    const events = new Set((hub.hub.hub.db.prepare("SELECT DISTINCT event FROM audit_events WHERE event LIKE 'savesphere.capture-%'").all() as Array<{ event: string }>).map((r) => r.event));
    expect([...events].sort()).toEqual(['savesphere.capture-duplicate', 'savesphere.capture-received', 'savesphere.capture-refused'].filter((event) => events.has(event)));
    expect(events.has('savesphere.capture-received')).toBe(true);
    expect(events.has('savesphere.capture-duplicate')).toBe(true);
    const everything = JSON.stringify([hubAudit('savesphere.capture-received'), hubAudit('savesphere.capture-duplicate')]);
    expect(everything).not.toContain('replay.example');
    expect(everything).not.toContain('thoughts');
  });
});
