// Phase 32-SS2 exit gate (PD-180), Android offline-merge half (Milestone 887): two Android replicas (the real mobile replica over real SQLite files, the real sync engine and the
// real typed `@dude-devtools/api-client` through `createMobileReplicaHubPort`) against ONE real in-process Hub (the Hub's own test harness over a real savesphere.db, document store and
// blob store). The desktop half is e2e/sync/40-savesphere-offline-merge.spec.ts; this mirrors its cases for the replica Android ships.
//
// Lives under tests/, not apps/mobile, because the Yjs-driven part needs `@dude-devtools/savesphere-doc` (Hub, web and editor only): `apps/mobile` source must never import Yjs
// (PD-157, PD-173), and the boundary scripts scan every non-spec file under apps/mobile. It plays the part of the Android WebView editor host: it turns a Y.Doc edit into the
// opaque update plus derived passages the native replica stores, and applies what native hands back. Native code never decodes an update.
// Run by `npm run test:electron` (vitest.electron.config.mts includes tests/savesphere-*.spec.ts). Pure Node: no device, no Hub process, no network beyond loopback.
import { DatabaseSync } from 'node:sqlite';
import https from 'node:https';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { createHubClient } from '@dude-devtools/api-client';
import type { HubClient, HubRequest, HubResponse, HubTransport } from '@dude-devtools/api-client';
import { SYNC_WIRE_CATEGORY_IDS, wireCategoryFlags } from '@dude-devtools/contracts/hub';
import type { SaveSphereItem } from '@dude-devtools/contracts/hub';
import { VAULT_ITEM_TYPES, createUuidv7Generator } from '@dude-devtools/savesphere';
import { captureUpdates, collectBlocks, blockIdOf, contentFragment, createNoteDoc, extractFromDoc } from '@dude-devtools/savesphere-doc';
import { paragraph } from '../packages/savesphere-doc/src/__fixtures__/note-builder.js';
import { deviceToken, enrolled, newDevice } from '../apps/hub/src/server/device-test-helpers.js';
import type { SimDevice } from '../apps/hub/src/server/device-test-helpers.js';
import { MIB, startUploadHub } from '../apps/hub/src/server/uploads-test-helpers.js';
import type { UploadHub } from '../apps/hub/src/server/uploads-test-helpers.js';
import type { ApiResult, Signed } from '../apps/hub/src/server/auth-test-helpers.js';
import { migrateMobileDatabase } from '../apps/mobile/src/storage/migrations.js';
import type { SqlConnection, SqlDatabase, SqlValue } from '../apps/mobile/src/storage/sql.js';
import { createMobileReplicaHubPort } from '../apps/mobile/src/savesphere/hub-port.js';
import type { MobileReplicaHubPort } from '../apps/mobile/src/savesphere/hub-port.js';
import { createMobileReplica } from '../apps/mobile/src/savesphere/replica.js';
import type { MobileReplica } from '../apps/mobile/src/savesphere/replica.js';
import { createMobileReplicaEngine } from '../apps/mobile/src/savesphere/sync-engine.js';
import type { MobileReplicaEngine, ReplicaEngineFiles, ReplicaSyncStatus } from '../apps/mobile/src/savesphere/sync-engine.js';
import type { DerivedData } from '../apps/mobile/src/savesphere/types.js';

const B = '/savesphere';
const BUDGET = 512 * MIB;

// ---- SQLite and files, the way the replica spec builds them ------------------------------------------------------------------------------------------------------

/** `node:sqlite` behind the mobile `SqlDatabase` port (what `expo-sqlite` is on the phone), in a FILE so a restart can reopen it. */
class NodeSql implements SqlDatabase {
  readonly db: DatabaseSync;
  private queue = Promise.resolve();
  constructor(file: string) { this.db = new DatabaseSync(file); }
  async exec(sql: string): Promise<void> { this.db.exec(sql); }
  async run(sql: string, ...values: SqlValue[]): Promise<void> { this.db.prepare(sql).run(...values); }
  async all<T>(sql: string, ...values: SqlValue[]): Promise<T[]> { return this.db.prepare(sql).all(...values) as T[]; }
  async first<T>(sql: string, ...values: SqlValue[]): Promise<T | null> { return (this.db.prepare(sql).get(...values) as T | undefined) ?? null; }
  async exclusive<T>(work: (tx: SqlConnection) => Promise<T>): Promise<T> {
    const previous = this.queue; let release!: () => void; this.queue = new Promise((resolve) => { release = resolve; }); await previous;
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = await work(this); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; } finally { release(); }
  }
  async close(): Promise<void> { this.db.close(); }
}

/** The private document directory in memory: a final file and a `.part` per digest. It outlives a database restart, like the files on a phone do. */
class MemoryFiles implements ReplicaEngineFiles {
  readonly finals = new Map<string, Uint8Array>();
  readonly parts = new Map<string, Uint8Array>();
  readonly deleted: string[] = [];
  async delete(sha: string): Promise<void> { this.deleted.push(sha); this.finals.delete(sha); this.parts.delete(sha); }
  async partialSize(sha: string): Promise<number> { return this.parts.get(sha)?.length ?? 0; }
  async append(sha: string, offset: number, chunk: Uint8Array): Promise<void> {
    const current = this.parts.get(sha) ?? new Uint8Array(0);
    if (current.length !== offset) throw new Error(`append at ${offset} but the part holds ${current.length}`);
    const next = new Uint8Array(current.length + chunk.length); next.set(current); next.set(chunk, current.length); this.parts.set(sha, next);
  }
  async readPartial(sha: string, offset: number, length: number): Promise<Uint8Array> { return this.parts.get(sha)!.slice(offset, offset + length); }
  async commit(sha: string, size: number): Promise<void> {
    const part = this.parts.get(sha);
    if (part === undefined || part.length !== size) throw new Error('The file size does not match.');
    this.finals.set(sha, part); this.parts.delete(sha);
  }
  async discardPartial(sha: string): Promise<void> { this.parts.delete(sha); }
}

// ---- The Hub and its callers --------------------------------------------------------------------------------------------------------------------------------------

let hub: UploadHub;
let root = '';

beforeAll(async () => {
  root = mkdtempSync(path.join(tmpdir(), 'dude-mobile-offline-merge-'));
  hub = await startUploadHub({ saveSphere: true, rateLimit: { flood: { perMinute: 6_000_000, burst: 1_000_000 }, read: { perMinute: 6_000_000, burst: 1_000_000 } } });
});
afterAll(async () => {
  for (const device of devices) await device.dispose();
  await hub?.close();
  try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* a leftover temp directory is harmless */ }
});

/** A strictly increasing edit clock driven by the Hub's injected clock, so "who edited later" is deterministic and no stamp is ever from the Hub's future. */
const editNow = (): Date => new Date((hub.clock.t += 1000));
const tick = (ms = 1000): void => { hub.clock.t += ms; };

/** The owner's current session; the purge test jumps the Hub clock past retention and signs in again, after which the old session has lapsed. */
const session: { current: Signed | undefined } = { current: undefined };
const owner = (method: string, p: string, body?: unknown, who: Signed = session.current ?? hub.owner): Promise<ApiResult> => hub.call(method, p, { cookie: who.cookie, csrf: who.csrf, ...(body === undefined ? {} : { body }) });
const ownerOk = async (method: string, p: string, body?: unknown, status = 200, who?: Signed): Promise<any> => {
  const res = await owner(method, p, body, who);
  expect(res.status, `${method} ${p} ${res.raw.body.slice(0, 300)}`).toBe(status);
  return res.json;
};

/** Device-credential transport (no cookie, no Origin, raw bytes for the blob route): what the app's pinned transport is on the phone. */
function deviceTransport(): HubTransport {
  return {
    request: (req: HubRequest): Promise<HubResponse> => new Promise((resolve, reject) => {
      const headers: Record<string, string> = { host: `localhost:${hub.hub.port}`, ...req.headers };
      const payload = req.body === undefined ? undefined : Buffer.from(JSON.stringify(req.body));
      if (payload !== undefined) { headers['content-type'] = 'application/json'; headers['content-length'] = String(payload.length); }
      const r = https.request({ host: '127.0.0.1', port: hub.hub.port, path: req.path, method: req.method, ca: hub.hub.tls.certPem, headers, servername: 'localhost' }, (res) => {
        const parts: Buffer[] = [];
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', () => {
          const body = Buffer.concat(parts);
          const flat: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) if (typeof v === 'string') flat[k] = v;
          const ok = (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300;
          resolve({ status: res.statusCode ?? 0, headers: flat, body: req.responseType === 'bytes' && ok ? new Uint8Array(body) : body.length === 0 ? undefined : (JSON.parse(body.toString('utf8')) as unknown) });
        });
      });
      r.on('error', reject);
      r.end(payload);
    }),
  };
}

// ---- Derived data and note shapes (the WebView host's side) ---------------------------------------------------------------------------------------------------------

function deriveFromDoc(doc: Y.Doc): DerivedData {
  const extracted = extractFromDoc(doc);
  return {
    passages: extracted.passages.map((p) => ({ blockId: p.blockId, kind: p.fieldKind, text: p.text })),
    links: extracted.links.map((l) => ({ blockId: l.blockId, targetItemId: l.targetItemId, ...(l.targetBlockId === undefined ? {} : { targetBlockId: l.targetBlockId }), ...(l.label === undefined ? {} : { label: l.label }) })),
  };
}
interface NoteShape { passages: Array<{ blockId: string; text: string }>; blockIds: string[]; text: string }
function shapeOf(doc: Y.Doc): NoteShape {
  const passages = extractFromDoc(doc).passages.map((p) => ({ blockId: p.blockId, text: p.text }));
  return { passages, blockIds: collectBlocks(contentFragment(doc)).map((b) => blockIdOf(b.element) ?? ''), text: passages.map((p) => p.text).join('\n') };
}
function docFromState(state: string): Y.Doc {
  const doc = createNoteDoc();
  Y.applyUpdate(doc, new Uint8Array(Buffer.from(state, 'base64')));
  return doc;
}

interface Faults { loseOpAck: number; loseDocAck: number }

/** One Android phone: a real `dude-devtools-mobile.db` file with the replica migration, the replica, the engine, a file layer and the WebView host's Y.Doc per open note. */
class AndroidDevice {
  readonly renderers = new Map<string, Y.Doc>();
  readonly faults: Faults = { loseOpAck: 0, loseDocAck: 0 };
  readonly statuses: ReplicaSyncStatus[] = [];
  readonly files = new MemoryFiles();
  db!: NodeSql;
  replica!: MobileReplica;
  engine!: MobileReplicaEngine;
  private token = '';
  private tokenAt = -Infinity;
  readonly client: HubClient = createHubClient(deviceTransport(), { clientProtocol: 1, minHubProtocol: 1 });
  private readonly newId = createUuidv7Generator(() => Date.now(), (length) => randomBytes(length));

  private constructor(readonly name: string, readonly sim: SimDevice, readonly file: string) {}

  /** Enrolls as an Android device (real pairing code, signature and token exchange) and opens its database. It has NOT turned SaveSphere on. */
  static async enroll(name: string): Promise<AndroidDevice> {
    const sim = newDevice();
    const made = new AndroidDevice(name, sim, path.join(root, `${name}-dude-devtools-mobile.db`));
    await enrolled(hub, hub.owner, sim, { platform: 'android' });
    await made.open();
    devices.push(made);
    return made;
  }

  get deviceId(): string { return this.sim.deviceId; }

  /** A device token, minted again when the Hub's clock has moved on (a test that jumps thirty days would otherwise hold an expired one). */
  async freshToken(): Promise<string> {
    if (this.token === '' || hub.clock.t - this.tokenAt > 5 * 60_000) {
      this.token = (await deviceToken(hub, this.sim)).token;
      this.tokenAt = hub.clock.t;
    }
    return this.token;
  }

  /** Opens `dude-devtools-mobile.db` (migration 2 creates the replica tables) and builds the replica, the port and the engine. A reopen starts from what is on disk. */
  async open(): Promise<void> {
    this.db = new NodeSql(this.file);
    await migrateMobileDatabase(this.db);
    this.replica = createMobileReplica({ db: this.db, now: editNow, newId: this.newId, blobFiles: this.files });
    const base = createMobileReplicaHubPort({ withToken: async (fn) => fn(this.client, await this.freshToken()) });
    const port: MobileReplicaHubPort = {
      ...base,
      pushOps: async (ops) => {
        const response = await base.pushOps(ops);
        if (this.faults.loseOpAck > 0) { this.faults.loseOpAck--; throw new Error('connection reset after the Hub applied the batch'); }
        return response;
      },
      pushDocUpdates: async (itemId, updates) => {
        const response = await base.pushDocUpdates(itemId, updates);
        if (this.faults.loseDocAck > 0) { this.faults.loseDocAck--; throw new Error('connection reset after the Hub applied the document batch'); }
        return response;
      },
    };
    this.engine = createMobileReplicaEngine({ replica: this.replica, hub: port, files: this.files, consent: () => true, now: editNow, backoff: { minMs: 1000, maxMs: 60_000, rateLimitMinMs: 5000 } });
    this.renderers.clear();
  }

  /** Closes the database handle with no shutdown protocol (the OS killed the app): the next `open` starts from what is on disk. */
  async crash(): Promise<void> { await this.db.close(); }
  async restart(): Promise<void> { await this.crash(); await this.open(); }
  async dispose(): Promise<void> { try { await this.db.close(); } catch { /* closed */ } }

  /** The device's own report that the SaveSphere category is on (the driver's `report()` on the phone). */
  async consent(on = true): Promise<void> {
    const flags = wireCategoryFlags({ ...Object.fromEntries(SYNC_WIRE_CATEGORY_IDS.map((id) => [id, false])), savesphere: on });
    const res = await hub.call('PUT', '/sync/state', { bearer: await this.freshToken(), noOrigin: true, body: { cursor: 0, pending: 0, quarantined: 0, conflicts: 0, stranded: 0, categories: flags, lastSyncAt: null } });
    expect(res.status, res.raw.body).toBe(200);
  }

  /** Flushes the Hub's materializer (the `doc` feed row and passages a body edit leaves) so a sync sees it without a timer. */
  private flushHub(): void { hub.ss!.docs.materializer.flush(); }

  async trySync(): Promise<ReplicaSyncStatus> {
    this.flushHub();
    const status = await this.engine.syncOnce({ assertActive() { /* foreground */ } });
    this.statuses.push(status);
    if (status.error === null) await this.refresh();
    return status;
  }
  async sync(): Promise<ReplicaSyncStatus> {
    const status = await this.trySync();
    if (status.error !== null || status.outcome !== 'ok') throw new Error(`${this.name}: sync ended ${status.outcome}: ${JSON.stringify(status.error)}`);
    return status;
  }
  /** Syncs until nothing is left to send or fetch (an op's acknowledgement can unlock a document push that unlocks a pull). */
  async settle(maxRuns = 6): Promise<ReplicaSyncStatus> {
    let status = await this.sync();
    for (let run = 1; run < maxRuns && ((await this.replica.hasPendingChanges()) || status.moreToDo); run++) status = await this.sync();
    return status;
  }

  // ---- the WebView host's side -------------------------------------------------------------------------------------------------------------------------------------

  private async applyStored(itemId: string, doc: Y.Doc): Promise<void> {
    const stored = await this.replica.materializeDoc(itemId);
    if (stored === null) return;
    doc.transact(() => {
      if (stored.snapshot !== null) Y.applyUpdate(doc, stored.snapshot);
      for (const entry of stored.updates) Y.applyUpdate(doc, entry.bytes);
      for (const entry of stored.pending) Y.applyUpdate(doc, entry.bytes);
    }, 'remote');
  }
  async openDoc(itemId: string): Promise<Y.Doc> {
    const doc = this.renderers.get(itemId) ?? createNoteDoc();
    this.renderers.set(itemId, doc);
    await this.applyStored(itemId, doc);
    return doc;
  }
  /** A local edit: every transaction becomes one base64-able opaque update with derived passages, which native stores without decoding. */
  async edit(itemId: string, change: (fragment: Y.XmlFragment) => void): Promise<void> {
    const doc = await this.openDoc(itemId);
    for (const update of captureUpdates(doc, () => change(contentFragment(doc)))) await this.replica.appendLocalUpdate(itemId, update, { derived: deriveFromDoc(doc) });
  }
  /** After a sync: apply the Hub's updates to every open note, then re-derive the notes native says are stale. */
  async refresh(): Promise<void> {
    for (const itemId of [...this.renderers.keys()]) await this.openDoc(itemId);
    for (const itemId of await this.replica.staleDerivedDocs()) {
      const doc = this.renderers.get(itemId) ?? (await this.openDoc(itemId));
      await this.replica.replaceDerived(itemId, deriveFromDoc(doc));
    }
  }
  async shape(itemId: string): Promise<NoteShape> { return shapeOf(await this.openDoc(itemId)); }
  /** What a restarted WebView sees: a brand-new document built only from native's bytes. */
  async freshShape(itemId: string): Promise<NoteShape> {
    const doc = createNoteDoc();
    await this.applyStored(itemId, doc);
    return shapeOf(doc);
  }
  async syncUntil(describe: string, ready: () => Promise<boolean>, timeoutMs = 20_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      await this.sync();
      if (await ready()) return;
      if (Date.now() > deadline) throw new Error(`${this.name}: still waiting for ${describe}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  async library() { return (await this.replica.listItems({ trashed: 'any', archived: 'any', limit: 500, sort: 'title', direction: 'asc' })).map(comparable).sort((x, y) => x.id.localeCompare(y.id)); }
  sqlCount(sql: string, ...params: SqlValue[]): number { return (this.db.db.prepare(sql).get(...params) as { n: number }).n; }
}
const devices: AndroidDevice[] = [];

const comparable = (i: SaveSphereItem | Awaited<ReturnType<MobileReplica['getItem']>> & object) => ({
  id: i.id, type: i.type, title: i.title, pinned: i.pinned, archived: i.archived, needsReview: i.needsReview, trashedAt: i.trashedAt, purgeEligible: i.purgeEligible,
  revision: i.revision, collectionIds: [...i.collectionIds].sort(), tags: [...i.tags].sort(), deletedEdit: i.deletedEdit, conflictOf: i.conflictOf,
});
async function hubItems(): Promise<SaveSphereItem[]> {
  const out: SaveSphereItem[] = [];
  let cursor: string | undefined;
  do {
    const page = await ownerOk('GET', `${B}/items?archived=any&trashed=any&limit=200${cursor === undefined ? '' : `&cursor=${encodeURIComponent(cursor)}`}`);
    out.push(...(page.items as SaveSphereItem[]));
    cursor = (page.nextCursor as string | null) ?? undefined;
  } while (cursor !== undefined);
  return out.sort((x, y) => x.id.localeCompare(y.id));
}
async function hubShape(itemId: string): Promise<NoteShape> {
  hub.ss!.docs.materializer.flush();
  return shapeOf(docFromState((await ownerOk('GET', `${B}/items/${itemId}/doc`)).state as string));
}

let M1: AndroidDevice;
let M2: AndroidDevice;

/** Both replicas hold exactly what the Hub holds: the same items (every metadata field) and the same note bodies (text and block ids), also after a rebuild from bytes. */
async function expectConverged(label: string, noteIds: readonly string[]): Promise<void> {
  const hubView = (await hubItems()).map(comparable);
  expect(await M1.library(), `${label}: M1 matches the Hub`).toEqual(hubView);
  expect(await M2.library(), `${label}: M2 matches the Hub`).toEqual(hubView);
  for (const id of noteIds) {
    const reference = await hubShape(id);
    for (const d of [M1, M2]) {
      expect(await d.shape(id), `${label}: ${d.name} body of ${id}`).toEqual(reference);
      expect(await d.freshShape(id), `${label}: ${d.name} reopened body of ${id}`).toEqual(reference);
    }
  }
}

const newItemId = createUuidv7Generator(() => Date.now(), (length) => randomBytes(length));
const ids = { body: newItemId(), meta: newItemId(), copy: newItemId(), trash: newItemId(), purge: newItemId(), keep: newItemId() } as const;
const attachment = { bytes: randomBytes(3000), sha: '' };
attachment.sha = createHash('sha256').update(attachment.bytes).digest('hex');
const NO_MARKERS = /<<<<|>>>>|====|CONFLICT|\[merge\]/i;

async function uploadedAttachment(itemId: string, payload: Uint8Array, name: string): Promise<void> {
  const created = await hub.create({ size: payload.length, chunkSize: MIB, name, mime: 'application/octet-stream' });
  expect(created.status, created.raw.body).toBe(201);
  const uploadId = created.json.uploadId as string;
  expect((await hub.put(uploadId, 0, payload)).status).toBe(200);
  expect((await hub.complete(uploadId)).status).toBe(200);
  await ownerOk('POST', `${B}/items/${itemId}/attachments`, { uploadId }, 201);
}

describe('Android offline merge against one Hub (PD-159, PD-171, PD-174, PD-180)', () => {
  it('keeps Yjs out of apps/mobile: no source or manifest names yjs, lib0 or a document package (the host does the Yjs, native stores opaque bytes)', () => {
    const mobile = path.resolve(import.meta.dirname, '../apps/mobile');
    const sources: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (['node_modules', 'android', '.expo', 'dist', 'assets'].includes(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.tsx?$/.test(entry.name)) sources.push(full);
      }
    };
    walk(path.join(mobile, 'src'));
    expect(sources.length).toBeGreaterThan(100);
    const forbidden = /(?:from\s*|import\s*\(\s*|require\s*\(\s*|import\s+)['"](?:yjs|lib0|y-protocols|@dude-devtools\/savesphere-doc|@dude-devtools\/savesphere-editor|@dude-devtools\/collab-doc)(?:\/[^'"]*)?['"]/;
    expect(sources.filter((file) => forbidden.test(readFileSync(file, 'utf8')))).toEqual([]);
    const manifest = JSON.parse(readFileSync(path.join(mobile, 'package.json'), 'utf8')) as { dependencies: Record<string, string>; devDependencies?: Record<string, string> };
    expect(Object.keys({ ...manifest.dependencies, ...manifest.devDependencies }).filter((d) => /yjs|lib0|savesphere-(?:doc|editor)|collab-doc/.test(d))).toEqual([]);
  });

  it('setup: two Android replicas, consent, preview and budget confirmation, an equal first sync with the attachment file', async () => {
    M1 = await AndroidDevice.enroll('M1');
    M2 = await AndroidDevice.enroll('M2');
    // Nothing is replicated until the device itself turned the category on: the Hub refuses with the closed consent reason.
    await expect(M1.engine.enable()).rejects.toMatchObject({ status: 403, reason: 'category-disabled' });
    expect(await M1.replica.state()).toMatchObject({ enabled: false, confirmed: false });
    await M1.consent(); await M2.consent();
    await M1.engine.enable();
    expect(await M1.engine.preview(BUDGET)).toMatchObject({ vaultExcluded: true, fits: true, platform: 'android', counts: { items: 0, attachments: 0 } });
    // Until the owner confirms the preview, a sync downloads nothing and says why.
    expect(await M1.engine.syncOnce({ assertActive() { /* foreground */ } })).toMatchObject({ outcome: 'not-enabled' });
    await M1.engine.confirm(BUDGET);
    expect(await M1.replica.state()).toMatchObject({ enabled: true, confirmed: true, budgetBytes: BUDGET });

    const titles: Record<string, string> = { body: 'Body merge note', meta: 'Metadata rules', copy: 'Tag limit note', trash: 'Trash me', purge: 'Purge me', keep: 'Control note' };
    for (const key of Object.keys(ids) as Array<keyof typeof ids>) {
      await M1.replica.createItem({ id: ids[key], type: 'note', title: titles[key] });
      await M1.edit(ids[key], (f) => f.push([paragraph(`${titles[key]}: first paragraph alpha`, `${key}-p1`), paragraph(`${titles[key]}: second paragraph beta`, `${key}-p2`), paragraph(`${titles[key]}: third paragraph gamma`, `${key}-p3`)]));
    }
    await M1.settle();
    expect((await M1.replica.listOps(['rejected'])).map((o) => `${o.type}:${o.reason}:${o.message}`)).toEqual([]);
    expect((await M1.replica.outbox()).ops).toMatchObject({ pending: 0, inflight: 0, rejected: 0, conflict: 0 });
    expect((await M1.replica.outbox()).docUpdates).toEqual({ pending: 0, inflight: 0, failed: 0 });

    await uploadedAttachment(ids.purge, attachment.bytes, 'evidence.bin');
    await M1.settle();
    expect((await M1.replica.usage()).blobBytes).toBe(attachment.bytes.length);

    await M2.engine.enable();
    const preview = await M2.engine.preview(BUDGET);
    expect(preview.counts).toMatchObject({ items: 6, notes: 6, attachments: 1 });
    expect(preview).toMatchObject({ fits: true, allFits: true, vaultExcluded: true });
    await M2.engine.confirm(BUDGET);
    await M2.settle();
    for (const d of [M1, M2]) for (const id of Object.values(ids)) await d.openDoc(id);
    await M2.refresh();

    await expectConverged('first sync', Object.values(ids));
    expect(M2.files.finals.get(attachment.sha), 'the attachment file was downloaded, hash verified').toEqual(new Uint8Array(attachment.bytes));
    expect((await M2.replica.usage()).blobBytes).toBe(attachment.bytes.length);
    expect((await M2.replica.search('alpha')).results.map((h) => h.item.id).sort(), 'titles and passages are searchable offline').toEqual(Object.values(ids).sort());
  }, 120_000);

  it('a. concurrent body edits through the opaque update log merge without markers: same text, same block ids, found by search', async () => {
    await M1.edit(ids.body, (f) => {
      ((f.get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, 'zephyrine ');
      f.push([paragraph('appended by M1 about zephyrine', 'a-new-1')]);
    });
    await M2.edit(ids.body, (f) => {
      const text = (f.get(0) as Y.XmlElement).get(0) as Y.XmlText;
      text.insert(text.length, ' quokka');
      f.insert(1, [paragraph('inserted by M2 about quokka', 'b-new-1')]);
    });
    expect((await M1.shape(ids.body)).text).not.toContain('quokka');
    expect((await M2.shape(ids.body)).text).not.toContain('zephyrine');
    expect((await M1.replica.outbox()).docUpdates.pending).toBeGreaterThan(0);
    // Native stored opaque bytes only: the pending rows decode (in the host) but the replica never needed Yjs to keep or send them.
    expect(M1.sqlCount('SELECT COUNT(*) AS n FROM doc_pending WHERE item_id = ?', ids.body)).toBeGreaterThan(0);

    await M1.settle(); await M2.settle();
    await M1.syncUntil("M2's edit", async () => (await M1.shape(ids.body)).text.includes('quokka'));
    await M2.syncUntil("M1's edit", async () => (await M2.shape(ids.body)).text.includes('zephyrine'));

    const merged = await hubShape(ids.body);
    expect(merged.text).toContain('zephyrine Body merge note: first paragraph alpha quokka');
    expect(merged.text).not.toMatch(NO_MARKERS);
    expect(merged.blockIds).toEqual(expect.arrayContaining(['a-new-1', 'b-new-1', 'body-p1', 'body-p2', 'body-p3']));
    expect(new Set(merged.blockIds).size, 'no duplicate block ids').toBe(merged.blockIds.length);
    for (const d of [M1, M2]) {
      expect(await d.shape(ids.body)).toEqual(merged);
      expect(await d.freshShape(ids.body)).toEqual(merged);
      expect((await d.replica.outbox()).docUpdates).toEqual({ pending: 0, inflight: 0, failed: 0 });
      for (const word of ['zephyrine', 'quokka']) expect((await d.replica.search(word)).results.map((h) => h.item.id), `${d.name} finds ${word}`).toContain(ids.body);
    }
    await expectConverged('after (a)', [ids.body]);
  }, 120_000);

  it('b. concurrent metadata: title last-writer-wins by edit time in BOTH arrival orders, tags add-wins, archive and pin both kept', async () => {
    expect((await M1.replica.getItem(ids.meta))!.revision).toBe((await M2.replica.getItem(ids.meta))!.revision);
    await M1.replica.editItem(ids.meta, { title: 'Title by M1', tags: ['alpha-tag'], archived: true });
    await M2.replica.editItem(ids.meta, { title: 'Title by M2', tags: ['beta-tag'], pinned: true });
    // The EARLIER edit reaches the Hub first: the later edit must still win the title.
    await M1.settle(); await M2.settle(); await M1.settle();
    expect((await M1.replica.listOps(['acked'])).filter((o) => o.type === 'item.update').map((o) => o.status)).toEqual(['applied']);
    expect((await M2.replica.listOps(['acked'])).map((o) => [o.type, o.status])).toEqual([['item.update', 'merged']]);
    const first = (await hubItems()).find((i) => i.id === ids.meta)!;
    expect(first).toMatchObject({ title: 'Title by M2', pinned: true, archived: true, needsReview: false, conflictOf: null, trashedAt: null });
    expect([...first.tags].sort(), 'add-wins: both concurrent tags kept').toEqual(['alpha-tag', 'beta-tag']);
    await expectConverged('after (b) round 1', [ids.meta]);

    // Round two, the other arrival order: M1 edits earlier, M2 edits later, and the LATER edit reaches the Hub FIRST.
    await M1.replica.editItem(ids.meta, { title: 'Round two by M1', tags: ['alpha-tag', 'beta-tag', 'gamma-tag'] });
    await M2.replica.editItem(ids.meta, { title: 'Round two by M2', tags: ['beta-tag', 'delta-tag'] }); // removes alpha-tag, adds delta-tag
    await M2.settle(); await M1.settle(); await M2.settle();
    const second = (await hubItems()).find((i) => i.id === ids.meta)!;
    expect(second.title, 'last writer wins whichever order the edits arrive in').toBe('Round two by M2');
    expect([...second.tags].sort(), 'both additions survive and the one removal made against the known base is honoured').toEqual(['beta-tag', 'delta-tag', 'gamma-tag']);
    expect(second).toMatchObject({ pinned: true, archived: true });
    await expectConverged('after (b) round 2', [ids.meta]);
  }, 120_000);

  it('c. over the tag limit the merge cannot settle: a linked conflict-of copy flagged needs_review on both devices, nothing lost', async () => {
    const aTags = Array.from({ length: 26 }, (_, i) => `a-tag-${String(i + 1).padStart(2, '0')}`);
    const bTags = Array.from({ length: 26 }, (_, i) => `b-tag-${String(i + 1).padStart(2, '0')}`);
    await M1.replica.editItem(ids.copy, { tags: aTags });
    await M2.replica.editItem(ids.copy, { tags: bTags, title: 'Tag limit note, M2' });
    await M1.settle(); await M2.settle();

    const op = (await M2.replica.listOps(['conflict'])).find((o) => o.type === 'item.update' && o.itemId === ids.copy);
    expect(op, "M2's edit was settled with a conflict copy").toMatchObject({ state: 'conflict', status: 'conflict-copied' });
    const copyId = op!.conflictCopyId!;
    expect(copyId).toBeTruthy();
    const all = await hubItems();
    const original = all.find((i) => i.id === ids.copy)!;
    const copy = all.find((i) => i.id === copyId)!;
    expect(copy).toMatchObject({ conflictOf: ids.copy, needsReview: true, type: 'note' });
    expect(original).toMatchObject({ conflictOf: null, needsReview: false });
    expect([...original.tags, ...copy.tags].sort(), 'one side on the item and the other on its copy: 52 of 52').toEqual([...aTags, ...bTags].sort());

    await M1.syncUntil('the copy and its body', async () => (await M1.replica.getItem(copyId)) !== null && (await M1.replica.materializeDoc(copyId)) !== null);
    await M2.syncUntil('the copy and its body', async () => (await M2.replica.getItem(copyId)) !== null && (await M2.replica.materializeDoc(copyId)) !== null);
    for (const d of [M1, M2]) {
      expect((await d.replica.needsReview()).map((i) => i.id), `${d.name} lists the copy for review`).toContain(copyId);
      expect(await d.replica.getItem(copyId)).toMatchObject({ conflictOf: ids.copy, needsReview: true });
      expect((await d.replica.listLinks(copyId)).map((l) => [l.kind, l.toItemId]), `${d.name} holds the conflict-of link`).toContainEqual(['conflict-of', ids.copy]);
    }
    expect((await hubShape(copyId)).text).toContain('Tag limit note: first paragraph alpha');
    await expectConverged('after (c)', [ids.copy, copyId]);
  }, 120_000);

  it('d. trash on one phone against an edit on the other: the item stays in the trash with the edit applied, its clock reset, flagged, not purge eligible', async () => {
    await M1.replica.trashItem(ids.trash);
    await M2.replica.editItem(ids.trash, { title: 'Edited by M2 while deleted' });
    await M2.edit(ids.trash, (f) => { const text = (f.get(0) as Y.XmlElement).get(0) as Y.XmlText; text.insert(text.length, ' phoenix'); });
    await M1.settle();
    const trashedByM1 = (await hubItems()).find((i) => i.id === ids.trash)!;
    expect(trashedByM1.trashedAt).not.toBeNull();
    expect(trashedByM1).toMatchObject({ deletedEdit: false, needsReview: false, purgeEligible: false });
    tick(); // the reset stamp is the Hub's clock: make it strictly later
    await M2.settle();
    const rule = (await hubItems()).find((i) => i.id === ids.trash)!;
    expect(rule.trashedAt, 'still in the trash').not.toBeNull();
    expect(Date.parse(rule.trashedAt!), 'the trash clock restarted').toBeGreaterThan(Date.parse(trashedByM1.trashedAt!));
    expect(rule).toMatchObject({ title: 'Edited by M2 while deleted', deletedEdit: true, needsReview: true, purgeEligible: false });
    expect((await M2.replica.listOps(['conflict'])).find((o) => o.type === 'item.update' && o.itemId === ids.trash), "M2's edit is kept as a finished conflict record, not dropped").toMatchObject({ state: 'conflict', deletedEdit: true });

    await M1.syncUntil("M2's body edit", async () => (await M1.shape(ids.trash)).text.includes('phoenix'));
    await M2.sync();
    for (const d of [M1, M2]) {
      const row = (await d.replica.getItem(ids.trash))!;
      expect(row, d.name).toMatchObject({ title: 'Edited by M2 while deleted', deletedEdit: true, needsReview: true, purgeEligible: false });
      expect(row.trashedAt).toBe(rule.trashedAt);
      expect((await d.replica.needsReview()).map((i) => i.id), `${d.name} lists it for review`).toContain(ids.trash);
      expect((await d.replica.listItems({})).map((i) => i.id), `${d.name}: hidden from the live list`).not.toContain(ids.trash);
      expect((await d.shape(ids.trash)).text).toContain('phoenix');
    }
    await expectConverged('after (d)', [ids.trash]);
    expect((await ownerOk('GET', `${B}/trash`))).toMatchObject({ trashed: 1, purgeEligible: 0 });
    expect((await ownerOk('POST', `${B}/purge/preview`, {})).summary).toMatchObject({ mode: 'eligible', items: 0 });
  }, 120_000);

  it('d2. a body-only edit to an item trashed elsewhere takes the same rule', async () => {
    await M1.replica.trashItem(ids.keep);
    await M2.edit(ids.keep, (f) => f.push([paragraph('written by M2 after M1 deleted the note', 'keep-late')]));
    await M1.settle();
    const trashedByM1 = (await hubItems()).find((i) => i.id === ids.keep)!;
    expect(trashedByM1).toMatchObject({ deletedEdit: false, needsReview: false });
    tick();
    await M2.settle();
    const after = (await hubItems()).find((i) => i.id === ids.keep)!;
    expect(after.trashedAt).not.toBeNull();
    expect(Date.parse(after.trashedAt!)).toBeGreaterThan(Date.parse(trashedByM1.trashedAt!));
    expect(after).toMatchObject({ deletedEdit: true, needsReview: true, purgeEligible: false });
    expect((await hubShape(ids.keep)).text).toContain('written by M2 after M1 deleted the note');
    await M1.syncUntil("M2's body edit", async () => (await M1.shape(ids.keep)).text.includes('written by M2'));
    await M2.sync();
    await expectConverged('after (d2)', [ids.keep]);
    expect(await ownerOk('GET', `${B}/trash`)).toMatchObject({ trashed: 2, purgeEligible: 0 });
  }, 120_000);

  it('e. a lost acknowledgement replays as duplicates, and a crash and reopen of the database resumes from durable cursors and an intact outbox', async () => {
    const idem = newItemId();
    await M1.replica.createItem({ id: idem, type: 'note', title: 'Idempotent note' });
    await M1.replica.trashItem(idem);
    await M1.replica.restoreItem(idem);
    await M1.edit(idem, (f) => f.push([paragraph('written once, pushed twice', 'idem-p1')]));
    expect((await M1.replica.outbox()).ops.pending).toBe(3);
    expect((await M1.replica.outbox()).docUpdates.pending).toBe(1);

    // The Hub commits the whole batch but the reply never arrives, then the app is killed: nothing is acknowledged locally.
    M1.faults.loseOpAck = 1; M1.faults.loseDocAck = 1;
    expect(await M1.trySync()).toMatchObject({ outcome: 'failed', error: { phase: 'ops', kind: 'unavailable' } });
    expect((await hubItems()).filter((i) => i.id === idem)).toHaveLength(1);
    await M1.restart();
    const ob = await M1.replica.outbox();
    expect(ob.ops.pending + ob.ops.inflight, 'the unacknowledged operations survived the restart').toBe(3);
    expect(ob.docUpdates.pending + ob.docUpdates.inflight).toBe(1);

    // The restarted app resends; the Hub answers every operation as a duplicate. The document push is lost the same way once, then repeated.
    const resend = await M1.trySync();
    expect(resend.ops).toMatchObject({ sent: 3, duplicates: 3, applied: 0, rejected: 0 });
    expect(resend.error).toMatchObject({ phase: 'docs-push' });
    expect((await M1.sync()).docs.pushed).toBe(1);
    expect(await M1.replica.outbox()).toMatchObject({ ops: { pending: 0, inflight: 0, rejected: 0 }, docUpdates: { pending: 0, inflight: 0, failed: 0 } });

    // One item at three revisions (create, trash, restore), exactly one stored update, one feed row per operation.
    expect((await hubItems()).find((i) => i.id === idem)).toMatchObject({ title: 'Idempotent note', revision: 3, trashedAt: null, deletedEdit: false });
    expect((await ownerOk('GET', `${B}/items/${idem}/doc/updates?afterSeq=0&limit=500`)).updates).toHaveLength(1);
    expect(hub.sdb.db.prepare("SELECT COUNT(*) AS n FROM change_feed WHERE entity_kind = 'item' AND entity_id = ?").get(idem)).toMatchObject({ n: 3 });
    // A hand replay of the acknowledged batch (what a lost acknowledgement looks like to the Hub) is answered duplicate and changes nothing.
    const envelopes = (await M1.replica.listOps(['acked'])).filter((o) => o.itemId === idem).map((o) => o.envelope);
    expect(envelopes).toHaveLength(3);
    const replay = await M1.client.saveSphereReplicaPushOps(await M1.freshToken(), envelopes);
    expect(replay.results.map((r) => r.status)).toEqual(['duplicate', 'duplicate', 'duplicate']);
    expect(hub.sdb.db.prepare("SELECT COUNT(*) AS n FROM change_feed WHERE entity_kind = 'item' AND entity_id = ?").get(idem)).toMatchObject({ n: 3 });

    // A crash between runs keeps the feed cursor: M2 changes one item, M1 restarts, and only the new rows are read.
    await M2.settle(); await M1.settle();
    const cursor = await M1.replica.feedCursor();
    await M2.replica.editItem(ids.meta, { title: 'Changed by M2 before M1 restarts' });
    await M2.settle();
    await M1.restart();
    expect(await M1.replica.feedCursor(), 'the cursor is durable').toBe(cursor);
    const resumed = await M1.sync();
    expect(resumed.feed.entries).toBeGreaterThan(0);
    expect((await M1.replica.getItem(ids.meta))!.title).toBe('Changed by M2 before M1 restarts');
    await M2.settle();
    await expectConverged('after (e)', [ids.meta, idem]);
    // The reopened database held every row, document byte and passage (the check above compares the rebuilt bodies); its own integrity is intact.
    expect((M1.db.db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check).toBe('ok');
  }, 120_000);

  it('f. a purged item arrives as a tombstone and is removed from both replicas with its passages, update log and the blob file through the files port', async () => {
    for (const d of [M1, M2]) {
      expect(await d.replica.listAttachments(ids.purge), d.name).toHaveLength(1);
      expect((await d.replica.usage()).blobBytes).toBe(attachment.bytes.length);
      expect(d.files.finals.has(attachment.sha), `${d.name}: the blob file is on the device`).toBe(true);
    }
    await M1.replica.trashItem(ids.purge);
    await M1.settle(); await M2.settle();
    // The owner permanently deletes it on the Hub: age the trash past retention, let the daily rule mark it, sign in again, preview, then apply with the single-use token.
    tick(31 * 24 * 3600_000);
    hub.ss!.purge.markExpired();
    const fresh = await hub.signIn();
    session.current = fresh;
    const preview = await ownerOk('POST', `${B}/purge/preview`, { itemIds: [ids.purge] }, 200, fresh);
    expect(preview.summary).toMatchObject({ mode: 'items', items: 1, attachments: 1, blobCount: 1 });
    const done = await ownerOk('POST', `${B}/purge`, { itemIds: [ids.purge], confirmToken: preview.confirmToken }, 200, fresh);
    expect(done).toMatchObject({ purged: 1, attachments: 1, blobsDeleted: 1 });
    expect((await owner('GET', `${B}/items/${ids.purge}`)).status).toBe(404);

    for (const d of [M1, M2]) {
      const status = await d.sync();
      expect(status.feed.tombstones, `${d.name} received the tombstone`).toBeGreaterThanOrEqual(1);
      expect(await d.replica.getItem(ids.purge), d.name).toBeNull();
      expect(await d.replica.listAttachments(ids.purge)).toEqual([]);
      expect(await d.replica.materializeDoc(ids.purge)).toBeNull();
      expect((await d.replica.search('Purge me')).results.map((h) => h.item.id)).not.toContain(ids.purge);
      expect((await d.replica.usage()).blobBytes, `${d.name}: the blob's bytes are freed`).toBe(0);
      expect(d.files.deleted, `${d.name}: the files port was asked to delete the blob`).toContain(attachment.sha);
      expect(d.files.finals.has(attachment.sha), `${d.name}: no blob file left`).toBe(false);
      expect(d.files.parts.has(attachment.sha)).toBe(false);
      for (const table of ['docs', 'doc_updates', 'doc_pending', 'passages', 'outbox_ops']) expect(d.sqlCount(`SELECT COUNT(*) AS n FROM ${table} WHERE item_id = ?`, ids.purge), `${d.name}.${table}`).toBe(0);
      // Every trace, down to the title: no table of the database holds the purged item's text any more.
      const dump = JSON.stringify(d.db.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '%_fts%' AND name NOT LIKE 'sqlite_%'").all().flatMap((t) => d.db.db.prepare(`SELECT * FROM "${(t as { name: string }).name}"`).all()), (_k, v) => (v instanceof Uint8Array ? Buffer.from(v).toString('latin1') : v));
      expect(dump, `${d.name}: no row mentions the purged note`).not.toContain('Purge me');
    }
    await expectConverged('after (f)', [ids.body, ids.meta, ids.copy, ids.trash, ids.keep]);
  }, 120_000);

  it('g. the vault is never present: refused by the replica service, by its schema CHECK, by the Hub, and never sent in a feed', async () => {
    expect(VAULT_ITEM_TYPES.length).toBeGreaterThan(0);
    for (const type of VAULT_ITEM_TYPES) {
      for (const d of [M1, M2]) {
        await expect(d.replica.createItem({ type, title: 'secret' })).rejects.toMatchObject({ code: 'vault-type' });
        expect(() => d.db.db.prepare("INSERT INTO items(item_id, type, title, created_at, updated_at) VALUES(?, ?, '', 't', 't')").run(`vault-${type}`, type)).toThrow(/CHECK constraint/i);
      }
      const id = newItemId();
      const rejected = await M1.client.saveSphereReplicaPushOps(await M1.freshToken(), [{ opId: `vault-${id}`, at: editNow().toISOString(), op: { type: 'item.create', id, itemType: type, title: 'secret' } }]);
      expect(rejected.results[0]).toMatchObject({ status: 'rejected', reason: 'vault-type' });
      expect((await M1.client.saveSphereReplicaReadEntities(await M1.freshToken(), [{ kind: 'item', id }])).items).toEqual([]);
      expect((await hubItems()).map((i) => i.id)).not.toContain(id);
    }
    for (const d of [M1, M2]) {
      expect((await d.replica.listItems({ trashed: 'any', archived: 'any', limit: 500 })).map((i) => i.type).filter((t) => t !== 'note' && t !== 'file')).toEqual([]);
      const tables = (d.db.db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')").all() as Array<{ name: string }>).map((r) => r.name);
      expect(tables.filter((name) => /vault|secure|credential|id_record/i.test(name)), `${d.name}: no vault table`).toEqual([]);
      expect(d.statuses.reduce((n, s) => n + s.feed.refusedVault, 0), `${d.name}: the Hub never sent a vault row`).toBe(0);
    }
  }, 60_000);

  it('ends intact: integrity checks on the database and both FTS indexes, empty outboxes, one library', async () => {
    for (const d of [M1, M2]) {
      await d.settle();
      expect((d.db.db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check).toBe('ok');
      expect(() => d.db.db.exec("INSERT INTO passages_fts(passages_fts) VALUES('integrity-check')")).not.toThrow();
      expect(() => d.db.db.exec("INSERT INTO items_fts(items_fts) VALUES('integrity-check')")).not.toThrow();
      expect(await d.replica.hasPendingChanges()).toBe(false);
      expect(await d.replica.state()).toMatchObject({ enabled: true, confirmed: true, lastError: null });
    }
    await expectConverged('final', [ids.body, ids.meta, ids.copy, ids.trash, ids.keep]);
  }, 60_000);
});
