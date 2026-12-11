import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { HUB_SAVESPHERE_EXPORT_PATHS, HUB_SAVESPHERE_VAULT_PATHS, SYNC_WIRE_CATEGORY_IDS, wireCategoryFlags } from '@dude-devtools/contracts/hub';
import { EXPORT_MANIFEST_PATH, EXPORT_STRUCTURE_PATH, EXPORT_VAULT_PATH } from '@dude-devtools/savesphere';
import { HUB_SNAPSHOT_SPEC, SAVESPHERE_FTS_TABLES, SAVESPHERE_KEPT_TABLES, SAVESPHERE_SCRUBBED_TABLES, SAVESPHERE_SNAPSHOT_SPEC, SCRUBBED_TABLES, createScrubbedSnapshotFile } from '../../backup/snapshot.js';
import { hubLoggerOptions } from '../../server/logger.js';
import { V, asBearer, asOwner, auditRows, cacheControl, mintVaultToken, reasonOf, vaultDevice } from '../../server/savesphere-vault-test-helpers.js';
import type { VaultDevice } from '../../server/savesphere-vault-test-helpers.js';
import { startUploadHub } from '../../server/uploads-test-helpers.js';
import type { UploadHub } from '../../server/uploads-test-helpers.js';
import { updateToBase64 } from '@dude-devtools/savesphere-doc';
import { currentStrokeHash, writeRecord } from '@dude-devtools/savesphere-doc';
import { InkStore } from '@dude-devtools/savesphere-ink';
import * as Y from 'yjs';
import { addParagraph, replica } from '../docs/doc-test-helpers.js';
import { readPackageToMap } from '../export/package-reader.js';

/**
 * The vault-leak suite (32-SS2, Milestone 887, PD-156, PD-175, PD-176, PD-178, PD-180): ONE consolidated proof that vault content exists, in the clear, only in the unlocked
 * in-memory read path. A vault holds one item of each of the three types, every title and field carrying a unique marker (an updated field and a trashed item too, so
 * old revisions exist), next to an ordinary library with a body, a tag, an attachment and a replica device. The markers (and the recovery key, the export passphrase and a
 * rejected password) are then looked for in every place they must not be: all `savesphere.db` tables including the FTS and shadow tables, passages, the feed, tombstones
 * and applied operations; the ordinary item, search, link and history routes; the replica routes of a confirmed device; the document socket; the DEFAULT export package
 * (every part, structure and states included) and the parts of a vault-including one; plaintext backup snapshots; audit rows; the Hub's captured structured log; the raw
 * bytes of both databases and their write-ahead logs; and the whole data directory and the working directory. Positive controls prove each probe can see what it looks for.
 * It re-asserts what the narrower specs (`savesphere-vault-leak.spec.ts`, `savesphere-vault-routes.spec.ts`, `savesphere-vault-token.spec.ts`, the export specs) already pin,
 * on purpose: this is the exit gate. Import is covered by the round-trip spec of Milestone 886, not here.
 */
const TAG = randomBytes(6).toString('hex');
const M = {
  credential: `vlkcred${TAG}`,
  note: `vlknote${TAG}`,
  idRecord: `vlkident${TAG}`,
  oldPassword: `vlkoldpw${TAG}`,
  trashed: `vlktrash${TAG}`,
  ink: `vlkink${TAG}`,
} as const;
const MARKS = Object.values(M);
const CONTROL = `controlnote${TAG}`;
const PASSPHRASE = `export passphrase ${TAG} correct horse`;
const WRONG_PASSWORD = `wrong-password-${TAG}`;
const S = '/savesphere';
const R = '/savesphere/replica';
const NOW_ISO = '2026-12-06T00:00:00.000Z';

let hub: UploadHub;
let recoveryKey = '';
let vaultIds: string[] = [];
let ordinaryId = '';
let device: VaultDevice;
let work = '';
const logLines: string[] = [];

beforeAll(async () => {
  hub = await startUploadHub({
    saveSphere: true,
    rateLimit: { flood: { perMinute: 6_000_000, burst: 1_000_000 }, read: { perMinute: 6_000_000, burst: 1_000_000 } },
    logger: hubLoggerOptions({ write: (chunk: string) => { logLines.push(chunk); } }, { DUDE_HUB_LOG_LEVEL: 'trace' }),
  });
  work = mkdtempSync(path.join(os.tmpdir(), 'ss-vault-leak-suite-'));
  const ss = hub.ss!;

  // The ordinary library the vault must stay out of: a note with a body (so passages, FTS and the export have content), a tag, a collection and an attachment.
  const collection = (await asOwner(hub, 'POST', `${S}/collections`, { name: 'Ordinary box' })).json as { id: string };
  const ordinary = await asOwner(hub, 'POST', `${S}/items`, { type: 'note', title: CONTROL, tags: ['ordinary-tag'], collectionIds: [collection.id] });
  expect(ordinary.status, ordinary.raw.body).toBe(201);
  ordinaryId = ordinary.json.id as string;
  for (const update of replica().edit((f) => { addParagraph(f, 'blk-control', `${CONTROL} body paragraph`); })) ss.docs.applyUpdate(ordinaryId, update, null);
  ss.docs.materializer.flush();
  const bytes = new TextEncoder().encode('an ordinary attachment');
  const upload = await hub.create({ size: bytes.length, chunkSize: 1024 * 1024, name: 'ordinary.txt', mime: 'text/plain' });
  const uploadId = upload.json.uploadId as string;
  expect((await hub.put(uploadId, 0, bytes)).status).toBe(200);
  expect((await hub.complete(uploadId)).status).toBe(200);
  expect((await asOwner(hub, 'POST', `${S}/items/${ordinaryId}/attachments`, { uploadId })).status).toBe(201);

  const feedBefore = (hub.sdb.db.prepare('SELECT COUNT(*) AS n FROM change_feed').get() as { n: number }).n;
  const make = await asOwner(hub, 'POST', `${V}/create`, {});
  expect(make.status, make.raw.body).toBe(200);
  recoveryKey = make.json.recoveryKey as string;
  const credential = await asOwner(hub, 'POST', `${V}/items`, { type: 'credential', title: `${M.credential} bank`, fields: { username: `${M.credential}-user`, password: `${M.oldPassword}`, url: `https://${M.credential}.example`, notes: `${M.credential}-notes` } });
  const note = await asOwner(hub, 'POST', `${V}/items`, { type: 'secure-note', title: `${M.note} note`, fields: { body: `${M.note} body text` } });
  const idRecord = await asOwner(hub, 'POST', `${V}/items`, { type: 'id-record', title: `${M.idRecord} passport`, fields: { number: `${M.idRecord}-number`, holder: M.idRecord, notes: `${M.idRecord}-notes` } });
  const trashed = await asOwner(hub, 'POST', `${V}/items`, { type: 'secure-note', title: `${M.trashed} trashed`, fields: { body: `${M.trashed} body` } });
  expect([credential.status, note.status, idRecord.status, trashed.status]).toEqual([201, 201, 201, 201]);
  vaultIds = [credential.json.id, note.json.id, idRecord.json.id, trashed.json.id] as string[];
  // A new revision (the old password stays in the ciphertext revision history), a trash, a copy (the one audited read) and a read.
  expect((await asOwner(hub, 'PATCH', `${V}/items/${vaultIds[0]}`, { fields: { password: `${M.credential}-password-two` } })).status).toBeLessThan(300);
  expect((await asOwner(hub, 'POST', `${V}/items/${vaultIds[3]}/trash`, {})).status).toBeLessThan(300);
  expect((await asOwner(hub, 'POST', `${V}/items/${vaultIds[0]}/copy`, { field: 'password' })).status).toBe(200);
  // A rejected password attempt: its text must reach no log, audit row or file.
  expect((await asOwner(hub, 'POST', `${V}/lock`, {})).status).toBe(200);
  expect((await hub.call('POST', '/auth/step-up', { cookie: hub.owner.cookie, csrf: hub.owner.csrf, body: { password: WRONG_PASSWORD } })).status).toBeGreaterThanOrEqual(400);
  expect((await asOwner(hub, 'POST', `${V}/unlock`, {})).status).toBe(200);
  // The vault added no change_feed row: only the ordinary library did.
  expect((hub.sdb.db.prepare('SELECT COUNT(*) AS n FROM change_feed').get() as { n: number }).n).toBe(feedBefore);

  // A confirmed replica device (the Android app) that has the SaveSphere category on.
  device = await vaultDevice(hub);
  const flags = wireCategoryFlags({ ...Object.fromEntries(SYNC_WIRE_CATEGORY_IDS.map((id) => [id, false])), savesphere: true });
  expect((await asBearer(hub, device.token, 'PUT', '/sync/state', { cursor: 0, pending: 0, quarantined: 0, conflicts: 0, stranded: 0, categories: flags, lastSyncAt: null })).status).toBe(200);
  expect((await asBearer(hub, device.token, 'POST', `${R}/enable`, {})).status).toBe(200);
  expect((await asBearer(hub, device.token, 'POST', `${R}/confirm`, {})).status).toBe(200);
}, 120_000);

afterAll(async () => {
  await hub.ss?.exports?.idle();
  await hub?.close();
  if (work !== '') rmSync(work, { recursive: true, force: true });
});

// ---- helpers ---------------------------------------------------------------------------------------------------------------------------------------------------------

/** Rows and bytes as text: a BLOB becomes its latin1 characters, so a plaintext run inside it is found. */
const asText = (value: unknown): string => JSON.stringify(value, (_key, v) => (v instanceof Uint8Array ? Buffer.from(v).toString('latin1') : typeof v === 'bigint' ? v.toString() : v));
const fileText = (file: string): string => (existsSync(file) ? readFileSync(file).toString('latin1') : '');
const dbFile = (db: { prepare(sql: string): { all(): unknown[] } }): string => (db.prepare('PRAGMA database_list').all() as Array<{ file: string }>)[0]!.file;

/** What must be absent from anything ordinary: every marker, the recovery key, the export passphrase and the rejected password. */
const SECRETS = (): string[] => [...MARKS, recoveryKey, PASSPHRASE, WRONG_PASSWORD];
function expectNoSecrets(text: string, label: string): void {
  for (const secret of SECRETS()) expect(text.includes(secret), `${label} holds ${secret === recoveryKey ? 'the recovery key' : secret}`).toBe(false);
}
/** The same, and no vault item id either (an id is not secret, but an ordinary surface has no business naming one). */
function expectClean(text: string, label: string): void {
  expectNoSecrets(text, label);
  for (const id of vaultIds) expect(text.includes(id), `${label} names vault item ${id}`).toBe(false);
}
/** Every row of every table of a database (virtual and shadow tables included) as one text per table. */
function dumpTables(db: DatabaseSync, skip: ReadonlySet<string> = new Set()): Map<string, string> {
  const out = new Map<string, string>();
  const names = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name);
  for (const name of names) {
    if (skip.has(name) || name.startsWith('sqlite_')) continue;
    out.set(name, asText(db.prepare(`SELECT * FROM "${name}"`).all()));
  }
  return out;
}
const VAULT_TABLES = new Set(['vault_header', 'vault_items', 'vault_revisions', 'vault_primary_wrap']);

// ---- the probes can see ----------------------------------------------------------------------------------------------------------------------------------------------

describe('positive controls: each probe can see what it looks for', () => {
  it('the unlocked vault serves the markers in memory, search finds them there, and the ordinary routes and files hold the ordinary note', async () => {
    const credential = await asOwner(hub, 'GET', `${V}/items/${vaultIds[0]}`);
    expect(credential.raw.body).toContain(M.credential);
    expect(credential.raw.body).toContain(`${M.credential}-password-two`);
    expect((await asOwner(hub, 'POST', `${V}/search`, { q: M.note })).raw.body).toContain(vaultIds[1]);
    expect((await asOwner(hub, 'GET', `${S}/items`)).raw.body).toContain(CONTROL);
    expect((await asOwner(hub, 'GET', `${S}/search?q=${CONTROL}`)).raw.body).toContain(ordinaryId);
    hub.sdb.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    expect(fileText(hub.hub.paths.saveSphereDbPath)).toContain(CONTROL);
    expect(logLines.join('')).toContain(`${HUB_SAVESPHERE_VAULT_PATHS.items}/${vaultIds[0]}`); // the capture works: the vault route's PATH is logged, never its body
    expect(hub.sdb.db.prepare('SELECT COUNT(*) AS n FROM doc_blocks').get()).not.toEqual({ n: 0 });
    expect(hub.sdb.db.prepare('SELECT COUNT(*) AS n FROM change_feed').get()).not.toEqual({ n: 0 });
  });
});

// ---- stored data -----------------------------------------------------------------------------------------------------------------------------------------------------

describe('savesphere.db: the vault is in its own ciphertext tables and nowhere else', () => {
  it('has no marker, secret or vault item id in ANY other table: items, passages, the feed, tombstones, applied operations, history, FTS and every FTS shadow table', () => {
    const tables = dumpTables(hub.sdb.db, VAULT_TABLES);
    for (const required of ['items', 'doc_blocks', 'doc_blocks_fts', 'items_fts', 'change_feed', 'tombstones', 'applied_ops', 'doc_state', 'doc_updates', 'doc_snapshots', 'item_revisions', 'audit_outbox']) {
      expect([...tables.keys()], `the dump covers ${required}`).toContain(required);
    }
    expect([...tables.keys()].filter((name) => name.startsWith('doc_blocks_fts_') || name.startsWith('items_fts_')).length, 'FTS shadow tables are dumped too').toBeGreaterThanOrEqual(6);
    for (const [name, text] of tables) {
      if (name === 'audit_outbox') continue; // checked below: it may name an id in a vault event, never a marker
      expectClean(text, `savesphere.db.${name}`);
    }
    expect(hub.sdb.db.prepare("SELECT COUNT(*) AS n FROM doc_blocks_fts WHERE doc_blocks_fts MATCH 'vlk*'").get()).toEqual({ n: 0 });
    expect(hub.sdb.db.prepare("SELECT COUNT(*) AS n FROM items_fts WHERE items_fts MATCH 'vlk*'").get()).toEqual({ n: 0 });
    // No vault item is an `items` row: the ordinary id space has no vault type at all.
    expect(hub.sdb.db.prepare("SELECT COUNT(*) AS n FROM items WHERE type NOT IN ('note', 'file')").get()).toEqual({ n: 0 });
  });

  it('holds the vault only as ciphertext: no marker, recovery key or rejected password in vault_header, vault_items, vault_revisions or the primary wrap', () => {
    const tables = dumpTables(hub.sdb.db);
    for (const name of VAULT_TABLES) {
      expect([...tables.keys()], name).toContain(name);
      expectNoSecrets(tables.get(name)!, `savesphere.db.${name}`);
    }
    expect(hub.sdb.db.prepare('SELECT COUNT(*) AS n FROM vault_items').get()).toEqual({ n: 4 });
    expect((hub.sdb.db.prepare('SELECT COUNT(*) AS n FROM vault_revisions').get() as { n: number }).n, 'the superseded password is kept as a ciphertext revision').toBeGreaterThanOrEqual(1);
  });

  it('classifies every vault table: ciphertext kept, the machine-bound wrap and vault_tokens scrubbed, and none of them is a full-text table', () => {
    const present = (hub.sdb.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'vault%'").all() as Array<{ name: string }>).map((r) => r.name).sort();
    expect(present).toEqual([...VAULT_TABLES].sort());
    for (const name of ['vault_header', 'vault_items', 'vault_revisions']) expect(SAVESPHERE_KEPT_TABLES as readonly string[], name).toContain(name);
    expect(SAVESPHERE_SCRUBBED_TABLES as readonly string[]).toContain('vault_primary_wrap');
    expect(SCRUBBED_TABLES as readonly string[]).toContain('vault_tokens');
    for (const name of VAULT_TABLES) {
      expect(Object.values(SAVESPHERE_FTS_TABLES).flat().map(String).join(' '), name).not.toContain(name);
      expect(SAVESPHERE_KEPT_TABLES as readonly string[] as string[]).not.toContain(`${name}_fts`);
    }
    expect((hub.hub.hub.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'vault_tokens'").get() as { n: number }).n).toBe(1);
  });

  it('keeps the audit rows of both databases to ids, counts and reason codes: no marker, no secret, and an id only in a vault event', () => {
    const rows = hub.hub.hub.db.prepare('SELECT event, detail_json FROM audit_events').all() as Array<{ event: string; detail_json: string }>;
    expectNoSecrets(asText(rows), 'dude-devtools.db audit_events');
    for (const id of vaultIds) expect(rows.filter((r) => r.detail_json.includes(id)).map((r) => r.event), id).toSatisfy((events: string[]) => events.every((e) => e.startsWith('savesphere.vault-')));
    expect(auditRows(hub, 'savesphere.vault-%').length).toBeGreaterThanOrEqual(3);
    expectNoSecrets(asText(hub.sdb.db.prepare('SELECT * FROM audit_outbox').all()), 'savesphere.db audit_outbox');
    // The rejected step-up is audited as a refusal and carries no password.
    expect(rows.some((r) => /step-up|auth\./.test(r.event))).toBe(true);
  });
});

// ---- the routes ------------------------------------------------------------------------------------------------------------------------------------------------------

describe('ordinary routes never return the vault', () => {
  it('item, search, feed, collection, tag, review, trash, link, history, document and attachment routes: lists are clean, a vault item id is 404', async () => {
    const lists = [
      `${S}/items`, `${S}/items?trashed=any&archived=any`, `${S}/items?type=note`, `${S}/items?type=file`, `${S}/items?needsReview=true`, `${S}/feed`, `${S}/collections`, `${S}/collections/tree`,
      `${S}/tags`, `${S}/needs-review`, `${S}/trash`, `${S}/settings/history`, `${S}/links`,
      `${S}/search?q=${M.credential}`, `${S}/search?q=${M.note}&trashed=any`, `${S}/search?q=vlk`, `${S}/search?q=passport`, `${S}/search?q=bank`, `${S}/search?q=body`, `${S}/search?q=${M.trashed}`,
    ];
    for (const route of lists) {
      const res = await asOwner(hub, 'GET', route);
      expect(res.status, `${route} ${res.raw.body.slice(0, 120)}`).toBeLessThan(500);
      expectClean(res.raw.body, route);
    }
    for (const id of vaultIds) {
      for (const route of [`${S}/items/${id}`, `${S}/items/${id}/doc`, `${S}/items/${id}/doc/updates`, `${S}/items/${id}/history`, `${S}/items/${id}/attachments`, `${S}/items/${id}/links`, `${S}/items/${id}/backlinks`]) {
        const res = await asOwner(hub, 'GET', route);
        expect(res.status, route).toBe(404);
        expectClean(res.raw.body, route);
      }
      for (const [method, route, body] of [['POST', `${S}/items/${id}/trash`, {}], ['POST', `${S}/items/${id}/restore`, {}], ['POST', `${S}/items/${id}/tags`, { name: 'x' }], ['PATCH', `${S}/items/${id}`, { basedOnRevision: 1, patch: { title: 'x' } }]] as const) {
        expect((await asOwner(hub, method, route, body)).status, `${method} ${route}`).toBe(404);
      }
      expect((await asOwner(hub, 'POST', `${S}/purge/preview`, { itemIds: [id] })).status, 'purge preview').toBeGreaterThanOrEqual(400);
    }
    for (const type of ['credential', 'secure-note', 'id-record']) expect((await asOwner(hub, 'POST', `${S}/items`, { type, title: `${M.credential} try` })).status, type).toBe(400);
    expect(hub.sdb.db.prepare("SELECT COUNT(*) AS n FROM items WHERE title LIKE 'vlk%'").get()).toEqual({ n: 0 });
  });

  it('replica routes of a confirmed device: feed, entities, operations, document, document updates and blobs carry no vault row, and a vault-typed create is rejected and stored nowhere', async () => {
    const feed = await asBearer(hub, device.token, 'GET', `${R}/feed?afterSeq=0&limit=1000`);
    expect(feed.status, feed.raw.body).toBe(200);
    expectClean(feed.raw.body, 'replica feed');
    expect(feed.raw.body).toContain(ordinaryId);
    const entities = await asBearer(hub, device.token, 'POST', `${R}/entities`, { refs: [{ kind: 'item', id: ordinaryId }, ...vaultIds.map((id) => ({ kind: 'item', id }))] });
    expect(entities.status, entities.raw.body).toBe(200);
    expect(entities.json.missing).toHaveLength(vaultIds.length);
    expect(entities.json.items.map((i: { id: string }) => i.id)).toEqual([ordinaryId]);
    // `missing` echoes the ids the caller asked for; what the Hub RETURNS (every row it holds) must hold no vault content.
    expectNoSecrets(entities.raw.body, 'replica entities');
    expectClean(asText({ items: entities.json.items, collections: entities.json.collections, tags: entities.json.tags, links: entities.json.links, attachments: entities.json.attachments }), 'replica entities rows');
    for (const id of vaultIds) {
      for (const route of [`${R}/items/${id}/doc`, `${R}/items/${id}/doc/updates?afterSeq=0`]) {
        const res = await asBearer(hub, device.token, 'GET', route);
        expect(res.status, route).toBe(404);
        expectClean(res.raw.body, route);
      }
      expect((await asBearer(hub, device.token, 'POST', `${R}/items/${id}/doc/updates`, { updates: [{ update: 'AAAA' }] })).status).toBe(404);
    }
    const blob = await asBearer(hub, device.token, 'GET', `${R}/blobs/${'1'.repeat(64)}`);
    expect(blob.status).toBe(404);
    expectClean(blob.raw.body, 'replica blob');
    for (const type of ['credential', 'secure-note', 'id-record']) {
      const id = `vaultish-${type}`;
      const ops = await asBearer(hub, device.token, 'POST', `${R}/ops`, { ops: [{ opId: `o-${type}`, at: NOW_ISO, op: { type: 'item.create', id, itemType: type, title: `${M.credential} try` } }] });
      expect(ops.status, ops.raw.body).toBe(200);
      expect(ops.json.results[0]).toMatchObject({ status: 'rejected', reason: 'vault-type' });
      expect(hub.sdb.db.prepare('SELECT COUNT(*) AS n FROM items WHERE id = ?').get(id)).toEqual({ n: 0 });
      expect(hub.sdb.db.prepare('SELECT COUNT(*) AS n FROM applied_ops WHERE op_id = ?').get(`o-${type}`)).toEqual({ n: 0 });
    }
    // The feed is still clean after those attempts, and nothing of the vault appeared in it.
    expectClean((await asBearer(hub, device.token, 'GET', `${R}/feed?afterSeq=0&limit=1000`)).raw.body, 'replica feed after');
  });

  it('handwriting recognized in a vault note never reaches an ink passage or FTS outside the vault rules (PD-224): the document routes refuse the record update and nothing is indexed', async () => {
    // What a device that recognized a vault note's ink would hold: a document with an ink block, a stroke and a record carrying the marker.
    const writer = replica();
    writer.edit((frag) => {
      const el = new Y.XmlElement('inkBlock');
      frag.insert(0, [el]);
      el.setAttribute('blockId', 'inkv1');
    });
    const recognized = Y.encodeStateAsUpdate(writer.doc);
    new InkStore(writer.doc, { container: 'ink:inkv1' }).add({ id: 's1', tool: 'pen', brush: 'pressure-pen', size: 2.4, color: 'auto', startTime: 1, points: Array.from({ length: 6 }, (_, i) => ({ x: i * 5, y: i * 3, t: i * 8, pressure: 0.5, tilt: 0.7, orientation: 3.9 })) });
    expect(writeRecord(writer.doc, 'inkv1', { lines: [{ text: `${M.ink} handwritten`, strokeIds: ['s1'] }], engine: 'test', engineVersion: '1', language: 'en', strokeHash: currentStrokeHash(writer.doc, 'inkv1'), recognizedAt: 1, source: 'device' })).toBe('written');
    const withRecord = Y.encodeStateAsUpdate(writer.doc);
    expect(recognized.byteLength).toBeLessThan(withRecord.byteLength);
    for (const id of vaultIds) {
      const body = { updates: [{ update: updateToBase64(withRecord) }] };
      expect((await asBearer(hub, device.token, 'POST', `${R}/items/${id}/doc/updates`, body)).status).toBe(404);
      expect(() => hub.ss!.docs.applyUpdate(id, withRecord, null)).toThrow();
    }
    for (const [name, text] of dumpTables(hub.sdb.db)) expect(text.includes(M.ink), `${name} holds the ink marker`).toBe(false);
    expect(hub.sdb.db.prepare("SELECT COUNT(*) AS n FROM doc_blocks WHERE kind = 'ink'").get()).toEqual({ n: 0 });
    expect(hub.sdb.db.prepare("SELECT COUNT(*) AS n FROM doc_blocks_fts WHERE doc_blocks_fts MATCH 'vlkink*'").get()).toEqual({ n: 0 });
  });

  it('the document socket refuses every vault item id and nothing in its transcript names a marker', async () => {
    const transcript: string[] = [];
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`wss://127.0.0.1:${hub.hub.port}/api/v1/savesphere/doc`, { ca: hub.hub.tls.certPem, headers: { cookie: `__Host-dude_session=${hub.owner.cookie}`, origin: `https://127.0.0.1:${hub.hub.port}` } });
      const timer = setTimeout(() => { ws.terminate(); reject(new Error(`timed out: ${transcript.join(' | ')}`)); }, 8000);
      let channel = 0;
      ws.on('message', (data: Buffer, isBinary: boolean) => {
        if (isBinary) { transcript.push(`binary:${data.toString('latin1')}`); return; }
        const text = data.toString('utf8');
        transcript.push(text);
        const message = JSON.parse(text) as { type: string };
        if (message.type === 'welcome') { channel += 1; ws.send(JSON.stringify({ type: 'open', channel, item: vaultIds[channel - 1] })); }
        if (message.type === 'opened') { clearTimeout(timer); ws.terminate(); reject(new Error('a vault item was opened over the document socket')); }
        if (message.type === 'doc-error') {
          if (channel < vaultIds.length) { channel += 1; ws.send(JSON.stringify({ type: 'open', channel, item: vaultIds[channel - 1] })); return; }
          clearTimeout(timer);
          ws.close();
          resolve();
        }
      });
      ws.on('error', reject);
      ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', protocolVersion: 3, minHubProtocol: 1 })));
    });
    expect(transcript.filter((t) => t.includes('doc-error'))).toHaveLength(vaultIds.length);
    expectNoSecrets(transcript.join('\n'), 'document socket transcript');
    expect(transcript.some((t) => t.includes('opened'))).toBe(false);
  });
});

// ---- exports, backups, logs, bytes -----------------------------------------------------------------------------------------------------------------------------

const E = (key: keyof typeof HUB_SAVESPHERE_EXPORT_PATHS): string => HUB_SAVESPHERE_EXPORT_PATHS[key].slice('/api/v1'.length);

async function runExport(body: Record<string, unknown>): Promise<string> {
  const preview = await asOwner(hub, 'POST', E('preview'), body.includeVault === true ? { includeVault: true } : {});
  expect(preview.status, preview.raw.body).toBe(200);
  const started = await asOwner(hub, 'POST', E('create'), { ...body, confirmToken: preview.json.confirmToken });
  expect(started.status, started.raw.body).toBe(202);
  await hub.ss!.exports!.idle();
  const job = hub.ss!.exports!.get(started.json.id as string);
  expect(job?.status, JSON.stringify(job)).toBe('complete');
  return started.json.id as string;
}

describe('the export', () => {
  it('the DEFAULT package has no vault in any part: manifest, structure, every Markdown file, every Yjs state and every original, and it records that no vault part exists', async () => {
    const id = await runExport({});
    const files = await readPackageToMap(hub.ss!.exports!.download(id).file);
    expect(files.size).toBeGreaterThan(4);
    expect(files.has(EXPORT_VAULT_PATH)).toBe(false);
    const manifest = JSON.parse(files.get(EXPORT_MANIFEST_PATH)!.toString('utf8')) as { vault: unknown; counts: { vaultItems: number }; parts: Array<{ kind: string; path: string }> };
    expect(manifest.vault).toEqual({ present: false });
    expect(manifest.counts.vaultItems).toBe(0);
    expect(manifest.parts.some((part) => part.kind === 'vault')).toBe(false);
    expect(files.has(EXPORT_STRUCTURE_PATH)).toBe(true);
    expect([...files.keys()].some((name) => name.startsWith('states/')), 'the Yjs states are part of what is searched').toBe(true);
    for (const [name, bytes] of files) {
      expectClean(bytes.toString('latin1'), `export part ${name}`);
      expectClean(bytes.toString('utf8'), `export part ${name} (utf8)`);
    }
    const markdown = [...files].filter(([name]) => name.startsWith('items/')).map(([, bytes]) => bytes.toString('utf8')).join('\n');
    expect(markdown, 'positive control: the ordinary note is in the Markdown').toContain(CONTROL);
    hub.ss!.exports!.delete(id, { kind: 'owner', id: hub.ownerId });
  }, 60_000);

  it('a vault-including package carries the vault only as the sealed part: every other part is clean, and the part and the manifest hold no marker, key or passphrase', async () => {
    const id = await runExport({ includeVault: true, exportPassphrase: PASSPHRASE });
    const files = await readPackageToMap(hub.ss!.exports!.download(id).file);
    const manifest = JSON.parse(files.get(EXPORT_MANIFEST_PATH)!.toString('utf8')) as { vault: { present: boolean; passphraseRequired?: boolean } };
    expect(manifest.vault).toMatchObject({ present: true, passphraseRequired: true });
    expect(files.has(EXPORT_VAULT_PATH)).toBe(true);
    for (const [name, bytes] of files) {
      expectNoSecrets(bytes.toString('latin1'), `vault-including export part ${name}`);
      if (name !== EXPORT_VAULT_PATH) expectClean(bytes.toString('latin1'), `vault-including export part ${name}`);
    }
    hub.ss!.exports!.delete(id, { kind: 'owner', id: hub.ownerId });
  }, 60_000);

  it('the export routes answer 403 to the Android vault token and to a device token, and an owner-only route answers 401 with no credential', async () => {
    const { token } = await mintVaultToken(hub, device);
    for (const [method, route, body] of [['POST', E('preview'), {}], ['POST', E('create'), { confirmToken: 'x'.repeat(43) }], ['GET', E('jobs')], ['GET', `${E('jobs')}/some-id`], ['GET', `${E('jobs')}/some-id/download`]] as Array<[string, string, unknown?]>) {
      expect((await asBearer(hub, token, method, route, body)).status, `vault token ${method} ${route}`).toBe(403);
      expect((await asBearer(hub, device.token, method, route, body)).status, `device token ${method} ${route}`).toBe(403);
      expect((await hub.call(method, route, { noOrigin: true, ...(body === undefined ? {} : { body }) })).status, `anonymous ${method} ${route}`).toBe(401);
    }
  });
});

describe('backups', () => {
  it('a plaintext savesphere.db snapshot holds the vault only as ciphertext: the machine-bound wrap and the audit outbox are emptied, and no marker or key is in the file', async () => {
    const snapshot = await createScrubbedSnapshotFile(hub.sdb.db, work, SAVESPHERE_SNAPSHOT_SPEC);
    try {
      const text = fileText(snapshot.file);
      expectNoSecrets(text, 'savesphere snapshot');
      expect(text, 'positive control: the ordinary content is kept').toContain(CONTROL);
      const copy = new DatabaseSync(snapshot.file);
      try {
        expect(copy.prepare('SELECT COUNT(*) AS n FROM vault_items').get()).toEqual({ n: 4 });
        expect(copy.prepare('SELECT COUNT(*) AS n FROM vault_header').get()).toEqual({ n: 1 });
        expect(copy.prepare('SELECT COUNT(*) AS n FROM vault_primary_wrap').get()).toEqual({ n: 0 });
        expect(copy.prepare('SELECT COUNT(*) AS n FROM audit_outbox').get()).toEqual({ n: 0 });
        expect(copy.prepare('SELECT COUNT(*) AS n FROM replicas').get()).toEqual({ n: 0 });
        for (const [name, dump] of dumpTables(copy, VAULT_TABLES)) expectClean(dump, `snapshot table ${name}`);
      } finally { copy.close(); }
    } finally { snapshot.dispose(); }
  });

  it('a plaintext dude-devtools.db snapshot keeps no vault token (hash or value) and none of the secrets', async () => {
    const { token } = await mintVaultToken(hub, await vaultDevice(hub));
    expect((hub.hub.hub.db.prepare('SELECT COUNT(*) AS n FROM vault_tokens').get() as { n: number }).n).toBeGreaterThan(0);
    const snapshot = await createScrubbedSnapshotFile(hub.hub.hub.db, work, HUB_SNAPSHOT_SPEC);
    try {
      const text = fileText(snapshot.file);
      expectNoSecrets(text, 'dude-devtools.db snapshot');
      expect(text).not.toContain(token);
      const copy = new DatabaseSync(snapshot.file);
      try { expect(copy.prepare('SELECT COUNT(*) AS n FROM vault_tokens').get()).toEqual({ n: 0 }); } finally { copy.close(); }
    } finally { snapshot.dispose(); }
  });
});

describe('logs, raw bytes and temporary files', () => {
  it('the captured structured log names routes, statuses and ids only: no marker, secret, password, header or body', async () => {
    // Make a few more vault calls so the log certainly saw reads, a refusal and a lock, then read what the Hub wrote.
    await asOwner(hub, 'GET', `${V}/items`);
    await asOwner(hub, 'GET', `${V}/items/${vaultIds[2]}`);
    await asOwner(hub, 'POST', `${V}/lock`, {});
    expect((await asOwner(hub, 'GET', `${V}/items/${vaultIds[2]}`)).status).toBe(409);
    expect((await asOwner(hub, 'POST', `${V}/unlock`, {})).status).toBe(200);
    const log = logLines.join('');
    expect(log.length).toBeGreaterThan(1000);
    expect(log).toContain('"statusCode":409');
    expectNoSecrets(log, 'the Hub log');
    expect(log).not.toMatch(/authorization|__Host-dude_session=[A-Za-z0-9]|ddt_[A-Za-z0-9_-]{20}|dvt_[A-Za-z0-9_-]{20}/i);
    expect(log).not.toContain(hub.owner.cookie);
  });

  it('the raw bytes of savesphere.db and dude-devtools.db and their write-ahead logs hold no marker, key or password, before and after a checkpoint, while the vault is unlocked', async () => {
    expect(((await asOwner(hub, 'GET', `${V}/status`)).json as { state: string }).state).toBe('unlocked');
    const files = [dbFile(hub.sdb.db), dbFile(hub.hub.hub.db)];
    for (const file of files) {
      for (const suffix of ['', '-wal']) expectNoSecrets(fileText(file + suffix), `${path.basename(file)}${suffix} (before checkpoint)`);
    }
    for (const db of [hub.sdb.db, hub.hub.hub.db]) db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    for (const file of files) {
      for (const suffix of ['', '-wal']) expectNoSecrets(fileText(file + suffix), `${path.basename(file)}${suffix} (after checkpoint)`);
    }
    expect(fileText(files[0]!)).toContain(CONTROL);
  });

  it('no file under the Hub data directory (blobs, uploads, exports, working copies) or the spec working directory holds a marker, key or passphrase in the clear', () => {
    const hits: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) { walk(full); continue; }
        if (statSync(full).size > 64 * 1024 * 1024) continue;
        const text = readFileSync(full).toString('latin1');
        for (const secret of SECRETS()) if (text.includes(secret)) hits.push(`${path.relative(hub.hub.paths.dataDir, full)}: ${secret === recoveryKey ? 'recovery key' : secret}`);
      }
    };
    walk(hub.hub.paths.dataDir);
    walk(work);
    expect(hits).toEqual([]);
    const exportsDir = path.join(hub.hub.paths.storageDir, 'exports');
    if (existsSync(exportsDir)) expect(readdirSync(exportsDir).filter((name) => name.startsWith('.work-'))).toEqual([]);
  });
});

// ---- classification, no-store and the credential matrix --------------------------------------------------------------------------------------------------------------

describe('vault routes: no-store, and who can reach what', () => {
  it('every vault route answers no-store, errors and refusals included', async () => {
    const id = vaultIds[0]!;
    const answers = [
      await asOwner(hub, 'GET', `${V}/status`),
      await asOwner(hub, 'GET', `${V}/items`),
      await asOwner(hub, 'GET', `${V}/items/${id}`),
      await asOwner(hub, 'GET', `${V}/items/${id}/revisions`),
      await asOwner(hub, 'GET', `${V}/items/nope`),
      await asOwner(hub, 'POST', `${V}/search`, { q: M.note }),
      await asOwner(hub, 'POST', `${V}/create`, {}), // already exists
      await asOwner(hub, 'POST', `${V}/items`, { type: 'note', title: 'x' }), // schema failure
      await asOwner(hub, 'POST', `${V}/destroy`, { confirmToken: 'x'.repeat(43) }), // spent or made-up token
      await asOwner(hub, 'POST', `${V}/unlock-recovery`, { recoveryKey: 'wrong' }),
      await hub.call('GET', `${V}/status`, { noOrigin: true }), // anonymous
      await asBearer(hub, device.token, 'GET', `${V}/items`), // device token
    ];
    expect(answers.map((a) => a.status)).toEqual(expect.arrayContaining([200, 400, 401, 403, 404, 409]));
    for (const answer of answers) expect(cacheControl(answer), `${answer.status} ${answer.raw.body.slice(0, 60)}`).toMatch(/no-store/);
    // Locked, the same reads refuse with a closed reason and no title, and unlocking restores the in-memory read path (the only place a marker is served).
    expect((await asOwner(hub, 'POST', `${V}/lock`, {})).status).toBe(200);
    const locked = [await asOwner(hub, 'GET', `${V}/items`), await asOwner(hub, 'GET', `${V}/items/${id}`), await asOwner(hub, 'POST', `${V}/search`, { q: M.note })];
    for (const answer of locked) {
      expect([answer.status, reasonOf(answer)], answer.raw.body).toEqual([409, 'vault-locked']);
      expectNoSecrets(answer.raw.body, 'locked vault answer');
      expect(cacheControl(answer)).toMatch(/no-store/);
    }
    expect((await asOwner(hub, 'POST', `${V}/unlock`, {})).status).toBe(200);
    expect((await asOwner(hub, 'GET', `${V}/items/${id}`)).raw.body).toContain(M.credential);
  });

  it('the Android vault token reaches the vault routes only: 403 on item, export, purge, replica, owner and device routes, 401 on the document socket', async () => {
    const dev = await vaultDevice(hub);
    const { token } = await mintVaultToken(hub, dev);
    expect((await asBearer(hub, token, 'GET', `${V}/items`)).status).toBe(200);
    const elsewhere: Array<[string, string, unknown?]> = [
      ['GET', `${S}/items`], ['POST', `${S}/items`, { type: 'note', title: 'T' }], ['GET', `${S}/items/${ordinaryId}`], ['GET', `${S}/search?q=x`], ['GET', `${S}/feed`], ['GET', `${S}/trash`],
      ['POST', `${S}/purge/preview`, {}], ['POST', `${S}/purge`, { confirmToken: 'x'.repeat(43) }],
      ['POST', E('preview'), {}], ['POST', E('create'), { confirmToken: 'x'.repeat(43) }], ['GET', E('jobs')],
      ['POST', `${R}/enable`, {}], ['GET', `${R}/feed`], ['POST', `${R}/entities`, { refs: [{ kind: 'item', id: 'a' }] }], ['POST', `${R}/ops`, { ops: [{ opId: 'x', at: NOW_ISO, op: { type: 'item.trash', id: 'a' } }] }], ['GET', `${R}/items/${ordinaryId}/doc`], ['GET', `${R}/blobs/${'a'.repeat(64)}`],
      ['GET', `${S}/items/${ordinaryId}/doc`], ['POST', '/auth/step-up', { password: 'x' }], ['GET', '/devices'], ['GET', '/sessions'], ['GET', '/audit'], ['GET', '/sync/summary'],
      // Vault routes that only the owner may reach, whatever the token.
      ['POST', `${V}/create`, {}], ['POST', `${V}/unlock-recovery`, { recoveryKey: 'x' }], ['POST', `${V}/rotate`, {}], ['POST', `${V}/destroy/preview`, {}], ['POST', `${V}/destroy`, { confirmToken: 'x' }],
    ];
    for (const [method, route, body] of elsewhere) {
      const res = await asBearer(hub, token, method, route, body);
      expect(res.status, `${method} ${route} ${res.raw.body.slice(0, 100)}`).toBe(403);
    }
    const status = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`wss://127.0.0.1:${hub.hub.port}/api/v1/savesphere/doc`, { ca: hub.hub.tls.certPem, headers: { authorization: `Bearer ${token}` } });
      ws.on('unexpected-response', (_req, res) => { res.resume(); resolve(res.statusCode ?? 0); });
      ws.on('open', () => { ws.close(); reject(new Error('the upgrade was accepted')); });
      ws.on('error', () => { /* unexpected-response also fires */ });
    });
    expect(status).toBe(401);
    expect(auditRows(hub, 'savesphere.item-purged')).toHaveLength(0);
    expect(((await asOwner(hub, 'GET', `${V}/status`)).json as { state: string }).state).toBe('unlocked');
  });

  it('a device token reaches the vault only through POST vault/token (and that needs the owner password): every other vault route is 403', async () => {
    const dev = await vaultDevice(hub);
    const withDeviceToken: Array<[string, string, unknown?]> = [
      ['GET', `${V}/status`], ['POST', `${V}/create`, {}], ['POST', `${V}/unlock`, {}], ['POST', `${V}/unlock-recovery`, { recoveryKey: 'x' }], ['POST', `${V}/lock`, {}],
      ['GET', `${V}/items`], ['POST', `${V}/items`, { type: 'secure-note', title: 'T' }], ['GET', `${V}/items/${vaultIds[0]}`], ['PATCH', `${V}/items/${vaultIds[0]}`, { title: 'T' }],
      ['POST', `${V}/items/${vaultIds[0]}/trash`, {}], ['POST', `${V}/items/${vaultIds[0]}/restore`, {}], ['POST', `${V}/items/${vaultIds[0]}/copy`, { field: 'password' }],
      ['GET', `${V}/items/${vaultIds[0]}/revisions`], ['POST', `${V}/search`, { q: M.note }], ['POST', `${V}/rotate`, {}], ['POST', `${V}/destroy/preview`, {}], ['POST', `${V}/destroy`, { confirmToken: 'x' }],
    ];
    for (const [method, route, body] of withDeviceToken) {
      const res = await asBearer(hub, dev.token, method, route, body);
      expect(res.status, `${method} ${route} ${res.raw.body.slice(0, 100)}`).toBe(403);
      expectNoSecrets(res.raw.body, `device token ${route}`);
    }
    const refused = await asBearer(hub, dev.token, 'POST', `${V}/token`, { password: WRONG_PASSWORD });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expectNoSecrets(refused.raw.body, 'a refused mint');
    expect((await asBearer(hub, dev.token, 'POST', `${V}/token`, {})).status).toBeGreaterThanOrEqual(400);
    const minted = await mintVaultToken(hub, dev);
    expect(minted.token).toMatch(/^dvt_/);
    expect(cacheControl(minted.res)).toMatch(/no-store/);
    // The minted bearer is vault-scoped: the owner session and the vault are untouched by any of the above.
    expect(((await asOwner(hub, 'GET', `${V}/status`)).json as { state: string }).state).toBe('unlocked');
  });
});
