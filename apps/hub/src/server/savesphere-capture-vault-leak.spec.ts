import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SYNC_WIRE_CATEGORY_IDS, wireCategoryFlags } from '@dude-devtools/contracts/hub';
import { CAPTURE_CHANNELS, deriveCaptureKey } from '@dude-devtools/savesphere';
import type { CaptureChannel } from '@dude-devtools/savesphere';
import type { ApiResult } from './auth-test-helpers.js';
import { hubLoggerOptions } from './logger.js';
import { V, asBearer, asOwner, vaultDevice } from './savesphere-vault-test-helpers.js';
import type { VaultDevice } from './savesphere-vault-test-helpers.js';
import { MIB, startUploadHub } from './uploads-test-helpers.js';
import type { UploadHub } from './uploads-test-helpers.js';

/**
 * The vault-leak suite, extended with the capture channels (32-SS3, Milestone 904, PD-138, PD-184, PD-200): NO capture path ever writes into the vault. A vault with marked items exists
 * and is unlocked (so a leak would be possible and a probe could see it); then every Hub-side capture channel runs through the real routes (the owner session, a device, an ingest token)
 * or the one capture service (the five server-side channels), with text, links and files. Afterwards the vault tables are byte-for-byte what they were, no capture row, item, blob
 * reference, search row, feed row, audit row or log line names a vault item or holds a marker or key, the item types are the three ordinary ones, and no capture credential reaches a vault
 * route. The Agent and Android halves are path-guarded in `device-agent/src/savesphere/capture/capture-runtime.spec.ts` and `apps/mobile/src/savesphere/capture/vault-guard.spec.ts`.
 */
const TAG = randomBytes(6).toString('hex');
const MARK = `capvlk${TAG}`;
const GENEROUS = { perMinute: 6_000_000, burst: 1_000_000 };
const V_TABLES = ['vault_header', 'vault_items', 'vault_revisions', 'vault_primary_wrap'] as const;
const logLines: string[] = [];

let hub: UploadHub;
let recoveryKey = '';
let vaultIds: string[] = [];
let device: VaultDevice;
let ingestSecret = '';
let counter = 0;
const key = (): string => `v${Date.now().toString(36)}${(counter += 1).toString(36)}${randomBytes(6).toString('hex')}`;
const asText = (value: unknown): string => JSON.stringify(value, (_k, v) => (v instanceof Uint8Array ? Buffer.from(v).toString('latin1') : typeof v === 'bigint' ? v.toString() : v));
const dump = (db: DatabaseSync, only: (name: string) => boolean): Map<string, string> => {
  const out = new Map<string, string>();
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>) {
    if (name.startsWith('sqlite_') || !only(name)) continue;
    out.set(name, asText(db.prepare(`SELECT * FROM "${name}"`).all()));
  }
  return out;
};
const vaultDigest = (): string => createHash('sha256').update([...dump(hub.sdb.db, (name) => (V_TABLES as readonly string[]).includes(name))].map(([n, t]) => `${n}=${t}`).join('\n')).digest('hex');

let before: { digest: string; counts: Record<string, number>; vaultEvents: number };

beforeAll(async () => {
  hub = await startUploadHub({
    saveSphere: true,
    rateLimit: { flood: GENEROUS, read: GENEROUS, ingestToken: GENEROUS, ingestUpload: GENEROUS, ingestFailure: GENEROUS },
    logger: hubLoggerOptions({ write: (chunk: string) => { logLines.push(chunk); } }, { DUDE_HUB_LOG_LEVEL: 'trace' }),
  });
  const make = await asOwner(hub, 'POST', `${V}/create`, {});
  expect(make.status, make.raw.body).toBe(200);
  recoveryKey = make.json.recoveryKey as string;
  const credential = await asOwner(hub, 'POST', `${V}/items`, { type: 'credential', title: `${MARK} bank`, fields: { username: `${MARK}-user`, password: `${MARK}-password`, url: `https://${MARK}.example`, notes: `${MARK}-notes` } });
  const note = await asOwner(hub, 'POST', `${V}/items`, { type: 'secure-note', title: `${MARK} note`, fields: { body: `${MARK} body text` } });
  const passport = await asOwner(hub, 'POST', `${V}/items`, { type: 'id-record', title: `${MARK} passport`, fields: { number: `${MARK}-number`, holder: MARK } });
  expect([credential.status, note.status, passport.status]).toEqual([201, 201, 201]);
  vaultIds = [credential.json.id, note.json.id, passport.json.id] as string[];
  expect((await asOwner(hub, 'GET', `${V}/items/${vaultIds[0]}`)).raw.body, 'positive control: the unlocked vault serves the marker').toContain(MARK);

  device = await vaultDevice(hub, 'windows');
  const flags = wireCategoryFlags({ ...Object.fromEntries(SYNC_WIRE_CATEGORY_IDS.map((id) => [id, false])), savesphere: true });
  expect((await asBearer(hub, device.token, 'PUT', '/sync/state', { cursor: 0, pending: 0, quarantined: 0, conflicts: 0, stranded: 0, categories: flags, lastSyncAt: null })).status).toBe(200);
  const minted = await asOwner(hub, 'POST', '/admin/ingest-tokens', { label: 'vault leak', scopes: ['ingest:capture', 'ingest:upload'] });
  expect(minted.status, minted.raw.body).toBe(201);
  ingestSecret = minted.json.secret as string;

  const counts: Record<string, number> = {};
  for (const table of V_TABLES) counts[table] = (hub.sdb.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  before = { digest: vaultDigest(), counts, vaultEvents: (hub.hub.hub.db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event LIKE 'savesphere.vault-%'").get() as { n: number }).n };
  expect(counts['vault_items']).toBe(3);
}, 120_000);
afterAll(async () => { await hub.close(); });

const text = (value: string): Uint8Array => new TextEncoder().encode(value);

/** One whole file uploaded by `who` (the owner session, the device or the ingest token). */
async function upload(who: 'owner' | 'device' | 'ingest', payload: Uint8Array, name: string): Promise<string> {
  const base = who === 'ingest' ? 'ingest/uploads' : 'uploads';
  const bearer = who === 'device' ? device.token : who === 'ingest' ? ingestSecret : undefined;
  const call = (method: string, p: string, body?: unknown): Promise<ApiResult> => (bearer === undefined ? asOwner(hub, method, p, body) : asBearer(hub, bearer, method, p, body));
  const created = await call('POST', `/${base}`, { size: payload.length, chunkSize: MIB, name });
  expect(created.status, created.raw.body).toBe(201);
  const id = created.json.uploadId as string;
  expect((await hub.put(id, 0, payload, { base, ...(bearer === undefined ? {} : { who: { bearer } }) })).status).toBe(200);
  expect((await call('POST', `/${base}/${id}/complete`)).status).toBe(200);
  return id;
}

const CAPTURE_TEXT = [
  `credential ${TAG}: my bank password is hunter2`, 'secure-note: a vault-looking note that is in fact ordinary text', 'id-record number 12345 holder A. Person',
  `vault ${MARK}-lookalike: user text that happens to contain the marker shape`,
];

describe('every Hub-side capture channel runs with a live, unlocked vault and writes nothing into it', () => {
  it('captures text, links and files on each public channel with its own credential, and the five server-side channels through the one capture service', async () => {
    const ok = (res: ApiResult): void => { expect([200, 201], res.raw.body).toContain(res.status); };
    // The owner session: the web capture box (quick), the PWA share target, the bookmarklet and the browser drop.
    for (const channel of ['quick', 'share-pwa', 'bookmarklet', 'drop'] as const) {
      ok(await asOwner(hub, 'POST', '/savesphere/captures', { idempotencyKey: key(), channel, text: `${CAPTURE_TEXT[0]} ${channel}` }));
      ok(await asOwner(hub, 'POST', '/savesphere/captures', { idempotencyKey: key(), channel, url: `https://capture.example/${channel}/${TAG}`, remark: CAPTURE_TEXT[3] }));
      ok(await asOwner(hub, 'POST', '/savesphere/captures', { idempotencyKey: key(), channel, files: [await upload('owner', text(`owner file ${channel} ${TAG}`), `${channel}.txt`)] }));
    }
    // A device (the desktop Agent: quick and drop; Android: share-android and quick) and an ingest token.
    for (const channel of ['quick', 'drop', 'share-android', 'watch-folder'] as const) {
      ok(await asBearer(hub, device.token, 'POST', '/savesphere/captures', { idempotencyKey: key(), channel, text: `${CAPTURE_TEXT[1]} ${channel}`, source: { deviceId: device.id } }));
      ok(await asBearer(hub, device.token, 'POST', '/savesphere/captures', { idempotencyKey: key(), channel, files: [await upload('device', text(`device file ${channel} ${TAG}`), `${channel}.bin`)], text: CAPTURE_TEXT[2] }));
    }
    ok(await hub.call('POST', '/ingest/captures', { bearer: ingestSecret, noOrigin: true, body: { idempotencyKey: key(), channel: 'ingest', text: CAPTURE_TEXT[3], url: `https://ingest.example/${TAG}` } }));
    ok(await hub.call('POST', '/ingest/captures', { bearer: ingestSecret, noOrigin: true, body: { idempotencyKey: key(), channel: 'ingest', files: [await upload('ingest', text(`ingest file ${TAG}`), 'ingest.txt')] } }));
    // The server-side channels have no HTTP route yet; the one service is what the mail and folder pipelines will call (derived keys, a system caller).
    const sha = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');
    const serverSide: CaptureChannel[] = CAPTURE_CHANNELS.filter((c) => ['mail-forward', 'gmail', 'graph-mail', 'teams', 'imap'].includes(c));
    expect(serverSide).toHaveLength(5);
    for (const channel of serverSide) {
      const outcome = hub.ss!.capture.capture({ idempotencyKey: deriveCaptureKey(channel, `message-${TAG}`, sha), channel, text: `${CAPTURE_TEXT[1]} ${channel}`, title: `Mail via ${channel}` }, { actor: { kind: 'system', id: 'mail-worker' }, principal: { kind: 'ingest', id: 'mail-worker' } });
      expect(outcome.result.outcome).toBe('created');
    }
    // Every channel captured at least one item.
    const channels = new Set((hub.sdb.db.prepare("SELECT DISTINCT channel FROM capture_events WHERE kind = 'captured'").all() as Array<{ channel: string }>).map((r) => r.channel));
    for (const channel of CAPTURE_CHANNELS) expect(channels.has(channel), `a ${channel} capture ran`).toBe(true);
  });

  it('left the vault tables byte-for-byte as they were: no row added, none changed, no key or revision touched', () => {
    for (const table of V_TABLES) expect((hub.sdb.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n, table).toBe(before.counts[table]);
    expect(vaultDigest()).toBe(before.digest);
    expect(hub.hub.hub.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'vault_tokens'").get()).toEqual({ n: 1 });
    expect(hub.hub.hub.db.prepare('SELECT COUNT(*) AS n FROM vault_tokens').get()).toEqual({ n: 0 });
  });

  it('made only ordinary items: no vault item type, no vault id in any capture table, blob reference, search row, feed row or document', () => {
    const types = (hub.sdb.db.prepare('SELECT DISTINCT type FROM items ORDER BY type').all() as Array<{ type: string }>).map((r) => r.type);
    expect(types.every((type) => ['note', 'file', 'bookmark'].includes(type)), types.join(',')).toBe(true);
    expect(hub.sdb.db.prepare("SELECT COUNT(*) AS n FROM items WHERE type IN ('credential', 'secure-note', 'id-record')").get()).toEqual({ n: 0 });
    expect((hub.sdb.db.prepare('SELECT COUNT(*) AS n FROM capture_events').get() as { n: number }).n).toBeGreaterThan(20);
    // Blob reference owners are the capture kinds only; there is no vault blob owner.
    const owners = (hub.sdb.db.prepare('SELECT DISTINCT owner_kind FROM blob_refs ORDER BY owner_kind').all() as Array<{ owner_kind: string }>).map((r) => r.owner_kind);
    expect(owners.every((kind) => ['attachment', 'upload', 'bookmark', 'derived-artifact'].includes(kind)), owners.join(',')).toBe(true);
    // Not one non-vault table names a vault item id, the recovery key or a vault-only marker (the lookalike text the capture carried is an ordinary note body and is allowed to hold the word).
    const tables = dump(hub.sdb.db, (name) => !(V_TABLES as readonly string[]).includes(name) && name !== 'audit_outbox');
    for (const [name, content] of tables) {
      for (const id of vaultIds) expect(content.includes(id), `savesphere.db.${name} names a vault item`).toBe(false);
      expect(content.includes(recoveryKey), `savesphere.db.${name} holds the recovery key`).toBe(false);
      expect(content.includes(`${MARK}-password`) || content.includes(`${MARK}-user`) || content.includes(`${MARK}-number`), `savesphere.db.${name} holds a vault field`).toBe(false);
    }
    // No search row is vault-owned: the vault item titles (a word only the vault uses) are in neither full-text index.
    expect(hub.sdb.db.prepare("SELECT COUNT(*) AS n FROM items_fts WHERE items_fts MATCH 'passport'").get()).toEqual({ n: 0 });
    expect(hub.sdb.db.prepare("SELECT COUNT(*) AS n FROM doc_blocks_fts WHERE doc_blocks_fts MATCH 'passport'").get()).toEqual({ n: 0 });
    // The change feed has no vault entity kind, and its rows name only captured items.
    const kinds = (hub.sdb.db.prepare('SELECT DISTINCT entity_kind FROM change_feed').all() as Array<{ entity_kind: string }>).map((r) => r.entity_kind);
    expect(kinds.every((kind) => !kind.includes('vault')), kinds.join(',')).toBe(true);
  });

  it('the ordinary search and the inbox never return a vault item, and the vault is still intact for its owner afterwards', async () => {
    for (const route of [`/savesphere/search?q=${MARK}`, '/savesphere/search?q=bank', '/savesphere/search?q=passport', '/savesphere/inbox?limit=200', '/savesphere/items?limit=200']) {
      const res = await asOwner(hub, 'GET', route);
      expect(res.status, route).toBe(200);
      for (const id of vaultIds) expect(res.raw.body.includes(id), `${route} names a vault item`).toBe(false);
      expect(res.raw.body.includes(`${MARK}-password`), `${route} holds a vault field`).toBe(false);
    }
    // The vault answers the owner exactly as before.
    const item = await asOwner(hub, 'GET', `${V}/items/${vaultIds[0]}`);
    expect(item.status).toBe(200);
    expect(item.raw.body).toContain(`${MARK}-password`);
    expect(((await asOwner(hub, 'GET', `${V}/items`)).json.items as unknown[]).length).toBe(3);
  });

  it('no capture credential reaches the vault: an ingest token is 401 on every vault route, and a device token is 403 (it can only mint the Android vault token with the owner password)', async () => {
    const routes: Array<[string, string, unknown?]> = [['GET', `${V}/status`], ['GET', `${V}/items`], ['GET', `${V}/items/${vaultIds[0]}`], ['POST', `${V}/unlock`, {}], ['POST', `${V}/items/${vaultIds[0]}/copy`, { field: 'password' }]];
    for (const [method, route, body] of routes) {
      const viaIngest = await hub.call(method, route, { bearer: ingestSecret, noOrigin: true, ...(body === undefined ? {} : { body }) });
      expect([route, viaIngest.status]).toEqual([route, 401]);
      const viaDevice = await asBearer(hub, device.token, method, route, body);
      expect([route, viaDevice.status]).toEqual([route, 403]);
      for (const res of [viaIngest, viaDevice]) expect(res.raw.body).not.toContain(MARK);
    }
  });

  it('wrote no audit row (either store) and no log line that names a vault item, a marker or a key; the vault audit stays at its own events', () => {
    const outbox = asText(hub.sdb.db.prepare('SELECT event, payload_json FROM audit_outbox').all());
    const hubRows = asText(hub.hub.hub.db.prepare('SELECT event, detail_json FROM audit_events').all());
    const log = logLines.join('');
    expect(log.length).toBeGreaterThan(500);
    for (const [where, haystack] of [['audit outbox', outbox], ['hub audit', hubRows], ['log', log]] as const) {
      expect(haystack.includes(MARK), `${where} holds the marker`).toBe(false);
      expect(haystack.includes(recoveryKey), `${where} holds the recovery key`).toBe(false);
      expect(haystack.includes(CAPTURE_TEXT[0]!), `${where} holds captured text`).toBe(false);
    }
    // The capture audit rows are the closed capture events, none of them a vault event.
    const captureEvents = (hub.hub.hub.db.prepare("SELECT DISTINCT event FROM audit_events WHERE event LIKE 'savesphere.capture-%'").all() as Array<{ event: string }>).map((r) => r.event);
    expect(captureEvents).toContain('savesphere.capture-received');
    expect((hub.hub.hub.db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event LIKE 'savesphere.vault-%'").get() as { n: number }).n).toBe(before.vaultEvents);
  });
});

describe('the capture sources have no road to the vault (the path guard the Agent and Android specs repeat for their own sources)', () => {
  const root = path.join(__dirname, '..');
  const SOURCES = [
    'savesphere/capture', 'savesphere/processing', 'savesphere/archive', 'ingest', 'uploads', 'net/safe-fetch', 'queue',
  ];
  const routeFiles = ['server/routes/savesphere-capture.ts', 'server/routes/ingest.ts', 'server/routes/uploads.ts', 'server/routes/savesphere-caller.ts', 'auth/ingest-auth.ts'];

  it('imports no vault module, and none reads or writes the vault tables', () => {
    const files = SOURCES.flatMap((dir) => readdirSync(path.join(root, dir)).filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts') && !f.includes('fixture') && !f.includes('testing')).map((f) => `${dir}/${f}`)).concat(routeFiles);
    expect(files.length).toBeGreaterThan(30);
    for (const file of files) {
      const source = readFileSync(path.join(root, file), 'utf8');
      const imports = source.split('\n').filter((line) => /^\s*(import|export)\b.*\bfrom\b/.test(line));
      expect(imports.filter((line) => /vault/i.test(line)), `${file} imports the vault`).toEqual([]);
      expect(/\bvault_(header|items|revisions|primary_wrap|tokens)\b/.test(source), `${file} names a vault table`).toBe(false);
    }
  });
});
