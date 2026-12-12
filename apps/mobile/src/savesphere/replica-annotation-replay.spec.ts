import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { HubApiError } from '@dude-devtools/api-client';
import type {
  SaveSphereAttachment, SaveSphereDocPullResponse, SaveSphereDocPushResponse, SaveSphereDocStateResponse, SaveSphereItem, SaveSphereMetadataOpEnvelope,
  SaveSphereReplicaBudget, SaveSphereReplicaFeedResponse, SaveSphereReplicaOpsResponse, SaveSphereReplicaPreview, SaveSphereReplicaState,
} from '@dude-devtools/contracts/hub';
import { pdfAnnotationsDocId } from '@dude-devtools/savesphere/doc-kinds';
import { migrateMobileDatabase } from '../storage/migrations';
import type { SqlConnection, SqlDatabase, SqlValue } from '../storage/sql';
import { DOC_PUSH_BATCH_BYTES, DOC_STATE_CEILING_BYTES, DOC_UPDATE_CEILING_BYTES } from './constants';
import type { MobileReplicaHubPort } from './hub-port';
import { createMobileReplica } from './replica';
import type { MobileReplica } from './replica';
import { createMobileReplicaEngine, decodeBase64, encodeBase64 } from './sync-engine';
import type { MobileReplicaEngine, ReplicaEngineFiles } from './sync-engine';
import type { ReplicaEntities, ReplicaEntityRef, ReplicaFeedEntry } from './types';

/**
 * The Android leg of the offline annotation merge suite (32-SS4, Milestone 982): `pdf-annotations` layers on the mobile replica and its sync engine. Android stores every update as opaque bytes (the WebView
 * owns Yjs, PD-173), so these cases are about which document an update belongs to, the order it reaches the Hub in, and what survives a crash, a refusal or a purge. The pdf host's own
 * `layer-update` -> `appendLocalUpdate` -> `layer-ack` cases live in `pdf-host/pdf-host.spec.ts` and are not repeated; this proves what the engine does with what the host stored.
 */

class NodeSql implements SqlDatabase {
  readonly db: DatabaseSync;
  private queue = Promise.resolve();
  constructor(file = ':memory:') { this.db = new DatabaseSync(file); }
  async exec(sql: string): Promise<void> { this.db.exec(sql); }
  async run(sql: string, ...values: SqlValue[]): Promise<void> { this.db.prepare(sql).run(...values); }
  async all<T>(sql: string, ...values: SqlValue[]): Promise<T[]> { return this.db.prepare(sql).all(...values) as T[]; }
  async first<T>(sql: string, ...values: SqlValue[]): Promise<T | null> { return (this.db.prepare(sql).get(...values) as T | undefined) ?? null; }
  async exclusive<T>(work: (tx: SqlConnection) => Promise<T>): Promise<T> {
    const previous = this.queue; let release!: () => void; this.queue = new Promise(resolve => { release = resolve; }); await previous;
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = await work(this); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; } finally { release(); }
  }
  async close(): Promise<void> { this.db.close(); }
}

class MemoryFiles implements ReplicaEngineFiles {
  readonly finals = new Map<string, Uint8Array>();
  readonly parts = new Map<string, Uint8Array>();
  async delete(sha: string): Promise<void> { this.finals.delete(sha); this.parts.delete(sha); }
  async partialSize(sha: string): Promise<number> { return this.parts.get(sha)?.length ?? 0; }
  async append(sha: string, offset: number, chunk: Uint8Array): Promise<void> {
    const current = this.parts.get(sha) ?? new Uint8Array(0);
    if (current.length !== offset) throw new Error('bad offset');
    const next = new Uint8Array(current.length + chunk.length); next.set(current); next.set(chunk, current.length); this.parts.set(sha, next);
  }
  async readPartial(sha: string, offset: number, length: number): Promise<Uint8Array> { return this.parts.get(sha)!.slice(offset, offset + length); }
  async commit(sha: string, size: number): Promise<void> {
    const part = this.parts.get(sha);
    if (part === undefined || part.length !== size) throw new Error('size');
    this.finals.set(sha, part); this.parts.delete(sha);
  }
  async discardPartial(sha: string): Promise<void> { this.parts.delete(sha); }
}

const T0 = '2026-12-06T10:00:00.000Z';
const bytes = (...v: number[]): Uint8Array => Uint8Array.from(v);
const hex = (b: Uint8Array | null): string => (b === null ? 'null' : Buffer.from(b).toString('hex'));
const sha256Hex = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');
const PDF_BYTES = bytes(1, 2, 3);
const SHA_A = sha256Hex(PDF_BYTES);
const SHA_B = sha256Hex(bytes(9, 9, 9));
const LAYER_A = pdfAnnotationsDocId('att1', SHA_A);
const hubItem = (id: string, overrides: Partial<SaveSphereItem> = {}): SaveSphereItem => ({
  id, type: 'file', title: `Item ${id}`, pinned: false, archived: false, needsReview: false, trashedAt: null, purgeEligible: false, revision: 1,
  createdAt: T0, updatedAt: T0, collectionIds: [], tags: [], deletedEdit: false, conflictOf: null, createdByDevice: null, ...overrides,
});
const pdfAttachment = (id: string, itemId: string, content = PDF_BYTES): SaveSphereAttachment => ({
  id, itemId, sha256: sha256Hex(content), name: `${id}.pdf`, mediaType: 'application/pdf', size: content.length, role: 'original', trashedAt: null, revision: 1, createdAt: T0,
});
const entry = (seq: number, entityKind: ReplicaFeedEntry['entityKind'], entityId: string, op: 'upsert' | 'delete' = 'upsert', revision = 1): ReplicaFeedEntry => ({ seq, entityKind, entityId, op, revision });
const page = (entries: ReplicaFeedEntry[]) => ({ entries, nextSeq: entries.at(-1)?.seq ?? 0, headSeq: entries.at(-1)?.seq ?? 0 });

/** The Hub as the engine sees it: a numbered feed, the three document calls keyed like the real Hub (item id for a note body, `doc_id` otherwise), dedupe by content and scripted failures. */
class Hub implements MobileReplicaHubPort {
  items = new Map<string, SaveSphereItem>();
  attachments = new Map<string, SaveSphereAttachment>();
  blobs = new Map<string, Uint8Array>();
  docs = new Map<string, Uint8Array[]>();
  feed: ReplicaFeedEntry[] = [];
  /** Every document call as it reached the wire. */
  wire: Array<{ call: string; itemId: string; docId: string | undefined; updates?: string[] }> = [];
  /** Consumed one per push call, in order; `undefined` lets the call through. */
  pushFailures: Array<Error | undefined> = [];
  refuse: (update: Uint8Array) => boolean = () => false;
  snapshotBytes: ((log: Uint8Array[]) => Uint8Array) | undefined;
  private seen = new Set<string>();
  private seq = 0;
  private touch(kind: ReplicaFeedEntry['entityKind'], id: string, op: 'upsert' | 'delete' = 'upsert', revision = 1): void { this.feed.push({ seq: ++this.seq, entityKind: kind, entityId: id, op, revision }); }
  putItem(item: SaveSphereItem): void { this.items.set(item.id, item); this.touch('item', item.id, 'upsert', item.revision); }
  purgeItem(id: string): void { this.items.delete(id); for (const [aid, a] of this.attachments) if (a.itemId === id) this.attachments.delete(aid); this.touch('item', id, 'delete', 0); }
  putAttachment(a: SaveSphereAttachment, content: Uint8Array): void { this.attachments.set(a.id, a); this.blobs.set(a.sha256, content); this.touch('attachment', a.id); }
  addDocUpdates(key: string, ...updates: Uint8Array[]): void { const log = this.docs.get(key) ?? []; log.push(...updates); this.docs.set(key, log); this.touch('doc', key, 'upsert', log.length); }

  async readFeed(query: { afterSeq: number; limit: number }): Promise<SaveSphereReplicaFeedResponse> {
    const after = this.feed.filter(e => e.seq > query.afterSeq);
    const entries = after.slice(0, query.limit).map(e => ({ ...e, at: T0, deviceId: null }));
    return { entries, nextSeq: entries.at(-1)?.seq ?? query.afterSeq, hasMore: after.length > entries.length, headSeq: this.seq };
  }
  async readEntities(refs: readonly ReplicaEntityRef[]): Promise<ReplicaEntities> {
    const out = { items: [] as SaveSphereItem[], attachments: [] as SaveSphereAttachment[] };
    for (const ref of refs) {
      if (ref.kind === 'item' && this.items.has(ref.id)) out.items.push(this.items.get(ref.id)!);
      if (ref.kind === 'attachment' && this.attachments.has(ref.id)) out.attachments.push(this.attachments.get(ref.id)!);
    }
    return out;
  }
  async pushOps(ops: readonly SaveSphereMetadataOpEnvelope[]): Promise<SaveSphereReplicaOpsResponse> { return { results: ops.map(o => ({ opId: o.opId, status: 'duplicate', appliedSeq: null })), headSeq: this.seq } as SaveSphereReplicaOpsResponse; }
  async getDoc(itemId: string, docId?: string): Promise<SaveSphereDocStateResponse> {
    this.wire.push({ call: 'getDoc', itemId, docId });
    const log = this.docs.get(docId ?? itemId) ?? [];
    const state = this.snapshotBytes?.(log) ?? Uint8Array.from(log.flatMap(u => [...u]));
    return { itemId, state: encodeBase64(state), seq: log.length, bytes: state.length };
  }
  async pushDocUpdates(itemId: string, updates: readonly string[], docId?: string): Promise<SaveSphereDocPushResponse> {
    this.wire.push({ call: 'pushDocUpdates', itemId, docId, updates: updates.map(u => Buffer.from(decodeBase64(u)).toString('hex')) });
    const failure = this.pushFailures.shift();
    if (failure !== undefined) throw failure;
    const decoded = updates.map(decodeBase64);
    if (decoded.some(this.refuse)) throw new HubApiError(413, 'payload-too-large', 'Too large.', 'update-too-large');
    const key = docId ?? itemId;
    const log = this.docs.get(key) ?? []; this.docs.set(key, log);
    const results = decoded.map(u => {
      const id = `${key}|${hex(u)}`;
      if (this.seen.has(id)) return { seq: log.length, duplicate: true };
      this.seen.add(id); log.push(u);
      return { seq: log.length, duplicate: false };
    });
    if (results.some(r => !r.duplicate)) this.touch('doc', key, 'upsert', log.length);
    return { results, lastSeq: log.length };
  }
  async pullDocUpdates(itemId: string, query: { afterSeq: number; limit: number; docId?: string }): Promise<SaveSphereDocPullResponse> {
    this.wire.push({ call: 'pullDocUpdates', itemId, docId: query.docId });
    const log = this.docs.get(query.docId ?? itemId) ?? [];
    const rows = log.map((u, i) => ({ seq: i + 1, update: encodeBase64(u), origin: 'client' as const, deviceId: null, at: T0 })).filter(r => r.seq > query.afterSeq);
    const updates = rows.slice(0, query.limit);
    return { updates, lastSeq: log.length, hasMore: rows.length > updates.length };
  }
  async getBlob(sha: string, range: { start: number; end: number }): Promise<{ status: 200 | 206; bytes: Uint8Array; start: number; end: number; size: number }> {
    const content = this.blobs.get(sha);
    if (content === undefined) throw new HubApiError(404, 'not-found', 'No such blob.', 'not-found');
    const end = Math.min(range.end, content.length - 1);
    return { status: 206, bytes: content.slice(range.start, end + 1), start: range.start, end, size: content.length };
  }
  async reportUsage(): Promise<unknown> { return {}; }
  private state(): SaveSphereReplicaState { return { enabled: true, confirmed: true, confirmedAt: T0, platform: 'android', budgetBytes: 2 ** 31, usedBytes: 0, lastSeq: 0, lastSyncedAt: null, headSeq: this.seq }; }
  async enable(): Promise<SaveSphereReplicaState> { return this.state(); }
  async preview(): Promise<SaveSphereReplicaPreview> { return {} as SaveSphereReplicaPreview; }
  async confirm(): Promise<SaveSphereReplicaState> { return this.state(); }
  async getBudget(): Promise<SaveSphereReplicaBudget> { return {} as SaveSphereReplicaBudget; }
  async setBudget(): Promise<SaveSphereReplicaBudget> { return {} as SaveSphereReplicaBudget; }
  async disable(): Promise<SaveSphereReplicaState> { return this.state(); }
}

const opened: NodeSql[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const db of opened.splice(0)) { try { await db.close(); } catch { /* closed */ } }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const run = { assertActive(): void { /* active */ } };

interface Rig { db: NodeSql; replica: MobileReplica; hub: Hub; engine: MobileReplicaEngine; files: MemoryFiles }
/** Opens a replica over `file` (memory by default) with a clock that moves one second per read, so the edit order is the `created_at` order. */
async function open(hub: Hub, file = ':memory:', first = true, limits: Parameters<typeof createMobileReplicaEngine>[0]['limits'] = {}): Promise<Rig> {
  const db = new NodeSql(file); opened.push(db); await migrateMobileDatabase(db);
  let n = 0;
  const clock = { at: Date.parse(T0) };
  const files = new MemoryFiles();
  const replica = createMobileReplica({ db, now: () => new Date(clock.at += 1000), newId: () => `id-${file === ':memory:' ? '' : 'f'}${first ? 'a' : 'b'}${String(++n).padStart(4, '0')}`, blobFiles: files });
  const engine = createMobileReplicaEngine({ replica, hub, files, consent: () => true, limits, now: () => new Date(clock.at), backoff: { minMs: 1000, maxMs: 60_000, rateLimitMinMs: 5000 } });
  if (first) { await engine.enable(); await engine.preview(); await engine.confirm(); }
  return { db, replica, hub, engine, files };
}
/** A file item `f1` with the PDF attachment `att1` on the Hub, synced into the replica. */
async function synced(extra: (hub: Hub) => void = () => undefined, limits: Parameters<typeof open>[3] = {}): Promise<Rig> {
  const hub = new Hub();
  hub.putItem(hubItem('f1'));
  hub.putAttachment(pdfAttachment('att1', 'f1'), PDF_BYTES);
  extra(hub);
  const r = await open(hub, ':memory:', true, limits);
  expect(await r.engine.syncOnce(run)).toMatchObject({ outcome: 'ok', error: null });
  return r;
}
const target = (docId: string, itemId = 'f1') => ({ itemId, docId });
const pendingRows = (db: NodeSql) => db.all<{ doc_id: string; item_id: string; kind: string; local_id: number; state: string }>('SELECT doc_id, item_id, kind, local_id, state FROM doc_pending ORDER BY doc_id, local_id');
const docRows = (db: NodeSql) => db.all<{ doc_id: string; item_id: string; kind: string; remote_seq: number; last_seq: number }>('SELECT doc_id, item_id, kind, remote_seq, last_seq FROM docs ORDER BY doc_id');
const count = async (db: NodeSql, table: string): Promise<number> => (await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`))!.n;

describe('offline edits to a layer replay in order, keyed by document', () => {
  it('queues pending updates per doc_id (not per item), keeps the edit order across two layers and pushes each under its own docId', async () => {
    const att2 = bytes(4, 5);
    const r = await synced(h => h.putAttachment(pdfAttachment('att2', 'f1', att2), att2));
    const layerB = pdfAnnotationsDocId('att2', sha256Hex(att2));
    await r.replica.appendLocalUpdate(target(LAYER_A), bytes(1), { opId: 'a1' });
    await r.replica.appendLocalUpdate(target(layerB), bytes(21), { opId: 'b1' });
    await r.replica.appendLocalUpdate(target(LAYER_A), bytes(2), { opId: 'a2' });
    await r.replica.appendLocalUpdate(target(layerB), bytes(22), { opId: 'b2' });
    await r.replica.appendLocalUpdate(target(LAYER_A), bytes(3), { opId: 'a3' });
    expect(await pendingRows(r.db)).toEqual([
      { doc_id: LAYER_A, item_id: 'f1', kind: 'pdf-annotations', local_id: 1, state: 'pending' },
      { doc_id: LAYER_A, item_id: 'f1', kind: 'pdf-annotations', local_id: 2, state: 'pending' },
      { doc_id: LAYER_A, item_id: 'f1', kind: 'pdf-annotations', local_id: 3, state: 'pending' },
      { doc_id: layerB, item_id: 'f1', kind: 'pdf-annotations', local_id: 1, state: 'pending' },
      { doc_id: layerB, item_id: 'f1', kind: 'pdf-annotations', local_id: 2, state: 'pending' },
    ]);
    // The oldest edit's document goes first; each document keeps its own order.
    expect((await r.replica.docsWithPendingUpdates()).map(d => d.docId)).toEqual([LAYER_A, layerB]);
    expect((await r.replica.materializeDoc(target(LAYER_A)))!.pending.map(p => p.opId)).toEqual(['a1', 'a2', 'a3']);
    expect((await r.replica.materializeDoc(target(layerB)))!.pending.map(p => p.opId)).toEqual(['b1', 'b2']);

    r.hub.wire.length = 0;
    expect(await r.engine.syncOnce(run)).toMatchObject({ outcome: 'ok', docs: { pushed: 5, pushFailed: 0 } });
    expect(r.hub.wire.filter(w => w.call === 'pushDocUpdates').map(w => [w.itemId, w.docId, w.updates])).toEqual([['f1', LAYER_A, ['01', '02', '03']], ['f1', layerB, ['15', '16']]]);
    expect(r.hub.docs.get(LAYER_A)!.map(hex)).toEqual(['01', '02', '03']);
    expect(r.hub.docs.get(layerB)!.map(hex)).toEqual(['15', '16']);
    expect(await pendingRows(r.db)).toEqual([]);
    expect((await r.replica.outbox()).docUpdates).toEqual({ pending: 0, inflight: 0, failed: 0 });
    expect(await r.replica.materializeDoc(target(LAYER_A))).toMatchObject({ lastSeq: 3, pending: [] });
  });

  it('is idempotent per op id: a host retry of the same update stores one row', async () => {
    const r = await synced();
    const first = await r.replica.appendLocalUpdate(target(LAYER_A), bytes(1), { opId: 'op-1' });
    const again = await r.replica.appendLocalUpdate(target(LAYER_A), bytes(1), { opId: 'op-1' });
    expect(first).toMatchObject({ localId: 1, duplicate: false });
    expect(again).toMatchObject({ localId: 1, duplicate: true });
    expect(await count(r.db, 'doc_pending')).toBe(1);
  });

  it('claims at most one 512 KiB batch of a layer, in order, and never claims an in-flight update twice', async () => {
    const r = await synced();
    const big = (n: number): Uint8Array => new Uint8Array(DOC_UPDATE_CEILING_BYTES).fill(n);
    for (const n of [1, 2, 3]) await r.replica.appendLocalUpdate(target(LAYER_A), big(n), { opId: `big-${n}` });
    expect(DOC_PUSH_BATCH_BYTES).toBe(2 * DOC_UPDATE_CEILING_BYTES);
    expect((await r.replica.claimDocUpdates(target(LAYER_A))).map(c => c.opId)).toEqual(['big-1', 'big-2']);
    expect((await r.replica.claimDocUpdates(target(LAYER_A))).map(c => c.opId)).toEqual(['big-3']);
    expect(await r.replica.claimDocUpdates(target(LAYER_A))).toEqual([]);
    expect((await r.replica.outbox()).docUpdates).toEqual({ pending: 0, inflight: 3, failed: 0 });
  });

  it.each([['the Hub numbered the pushed updates but the ack was lost', true], ['the push never reached the Hub', false]])(
    'replays the same updates once after a crash between claim and ack (%s), with no loss, reorder or duplicate row',
    async (_label, landed) => {
      const dir = mkdtempSync(join(tmpdir(), 'dude-annot-mobile-'));
      dirs.push(dir);
      const file = join(dir, 'mobile.db');
      const hub = new Hub();
      hub.putItem(hubItem('f1'));
      hub.putAttachment(pdfAttachment('att1', 'f1'), PDF_BYTES);
      const before = await open(hub, file, true);
      expect(await before.engine.syncOnce(run)).toMatchObject({ outcome: 'ok' });
      for (const [i, n] of [1, 2, 3].entries()) await before.replica.appendLocalUpdate(target(LAYER_A), bytes(n), { opId: `edit-${i + 1}` });
      const claimed = await before.replica.claimDocUpdates(target(LAYER_A));
      expect(claimed.map(c => c.opId)).toEqual(['edit-1', 'edit-2', 'edit-3']);
      if (landed) await hub.pushDocUpdates('f1', claimed.map(c => encodeBase64(c.bytes)), LAYER_A);
      await before.db.close();

      // The process restarts over the same file: the rows are on disk, in order, still marked in flight.
      const after = await open(hub, file, false);
      expect((await pendingRows(after.db)).map(r => [r.local_id, r.state])).toEqual([[1, 'inflight'], [2, 'inflight'], [3, 'inflight']]);
      expect((await after.replica.materializeDoc(target(LAYER_A)))!.pending.map(p => [p.opId, hex(p.bytes)])).toEqual([['edit-1', '01'], ['edit-2', '02'], ['edit-3', '03']]);
      expect(await after.replica.docsWithPendingUpdates()).toEqual([]);

      hub.wire.length = 0;
      expect(await after.engine.syncOnce(run)).toMatchObject({ outcome: 'ok', error: null, docs: { pushed: 3 } });
      expect(hub.wire.filter(w => w.call === 'pushDocUpdates')).toEqual([{ call: 'pushDocUpdates', itemId: 'f1', docId: LAYER_A, updates: ['01', '02', '03'] }]);
      expect(hub.docs.get(LAYER_A)!.map(hex)).toEqual(['01', '02', '03']);
      expect(await pendingRows(after.db)).toEqual([]);
      expect((await after.replica.outbox()).docUpdates).toEqual({ pending: 0, inflight: 0, failed: 0 });
      const doc = (await after.replica.materializeDoc(target(LAYER_A)))!;
      expect(doc).toMatchObject({ lastSeq: 3, pending: [] });
      expect(doc.updates.map(u => hex(u.bytes))).toEqual(['01', '02', '03']);
    },
  );

  it('releases a claimed batch when the push throws, so the next run sends it again in order', async () => {
    const r = await synced();
    for (const n of [1, 2]) await r.replica.appendLocalUpdate(target(LAYER_A), bytes(n));
    r.hub.pushFailures.push(new HubApiError(503, 'unavailable', 'Down.'));
    expect(await r.engine.syncOnce(run)).toMatchObject({ outcome: 'failed', stoppedIn: 'docs-push', error: { kind: 'unavailable' } });
    expect((await r.replica.outbox()).docUpdates).toEqual({ pending: 2, inflight: 0, failed: 0 });
    expect(r.hub.docs.get(LAYER_A)).toBeUndefined();
    expect(await r.engine.syncOnce(run)).toMatchObject({ outcome: 'ok', docs: { pushed: 2 } });
    expect(r.hub.docs.get(LAYER_A)!.map(hex)).toEqual(['01', '02']);
  });

  it('does not let a Hub refusal of one layer block another: a 404 skips that layer (kept, with its error) and the next one is pushed', async () => {
    const att2 = bytes(4, 5);
    const r = await synced(h => h.putAttachment(pdfAttachment('att2', 'f1', att2), att2));
    const layerB = pdfAnnotationsDocId('att2', sha256Hex(att2));
    await r.replica.appendLocalUpdate(target(LAYER_A), bytes(1));
    await r.replica.appendLocalUpdate(target(layerB), bytes(2));
    r.hub.pushFailures.push(new HubApiError(404, 'not-found', 'No such layer.', 'not-found'));
    const status = await r.engine.syncOnce(run);
    expect(status).toMatchObject({ outcome: 'ok', docs: { pushed: 1, skipped: 1 } });
    expect(r.hub.docs.get(layerB)!.map(hex)).toEqual(['02']);
    expect(r.hub.docs.get(LAYER_A)).toBeUndefined();
    expect(await pendingRows(r.db)).toEqual([{ doc_id: LAYER_A, item_id: 'f1', kind: 'pdf-annotations', local_id: 1, state: 'pending' }]);
    expect(await r.db.all('SELECT last_error FROM docs WHERE doc_id = ?', LAYER_A)).toEqual([{ last_error: 'not-found' }]);
  });

  it('fails one refused update for good (413) and keeps pushing the rest, never resending the failed one', async () => {
    const r = await synced();
    for (const n of [1, 2, 3]) await r.replica.appendLocalUpdate(target(LAYER_A), bytes(n));
    r.hub.refuse = b => b[0] === 2;
    expect(await r.engine.syncOnce(run)).toMatchObject({ outcome: 'ok', docs: { pushed: 2, pushFailed: 1 } });
    expect(r.hub.docs.get(LAYER_A)!.map(hex)).toEqual(['01', '03']);
    expect((await r.replica.outbox()).docUpdates).toEqual({ pending: 0, inflight: 0, failed: 1 });
    expect((await r.replica.materializeDoc(target(LAYER_A)))!.pending.map(p => hex(p.bytes))).toEqual(['02']);
    r.hub.wire.length = 0;
    await r.engine.syncOnce(run);
    expect(r.hub.wire.filter(w => w.call === 'pushDocUpdates')).toEqual([]);
  });
});

describe('one layer per exact file bytes', () => {
  const LAYER_NEW = pdfAnnotationsDocId('att1', SHA_B);

  it('keeps two layers of one attachment (a replaced file: different SHA-256) as separate documents with their own queues, bases and Hub numbers', async () => {
    const r = await synced(h => { h.addDocUpdates(LAYER_A, bytes(70), bytes(71), bytes(72)); h.addDocUpdates(LAYER_NEW, bytes(80)); });
    expect(LAYER_NEW).not.toBe(LAYER_A);
    expect(await docRows(r.db)).toEqual([
      expect.objectContaining({ doc_id: LAYER_A, item_id: 'f1', last_seq: 3 }),
      expect.objectContaining({ doc_id: LAYER_NEW, item_id: 'f1', last_seq: 1 }),
    ].sort((a, b) => String(a.doc_id).localeCompare(String(b.doc_id))));
    expect((await r.replica.materializeDoc(target(LAYER_A)))!.updates.map(u => hex(u.bytes))).toEqual(['46', '47', '48']);
    expect((await r.replica.materializeDoc(target(LAYER_NEW)))!.updates.map(u => hex(u.bytes))).toEqual(['50']);

    await r.replica.applyDocSnapshot(target(LAYER_A), bytes(100), 3);
    expect(await r.replica.materializeDoc(target(LAYER_A))).toMatchObject({ baseSeq: 3, updates: [] });
    expect(await r.replica.materializeDoc(target(LAYER_NEW))).toMatchObject({ baseSeq: 0, snapshot: null, lastSeq: 1 });

    await r.replica.appendLocalUpdate(target(LAYER_A), bytes(1));
    await r.replica.appendLocalUpdate(target(LAYER_NEW), bytes(2));
    await r.replica.appendLocalUpdate(target(LAYER_NEW), bytes(3));
    expect((await pendingRows(r.db)).map(p => [p.doc_id === LAYER_A ? 'A' : 'B', p.local_id])).toEqual([['A', 1], ['B', 1], ['B', 2]]);
    r.hub.wire.length = 0;
    await r.engine.syncOnce(run);
    const byDoc = new Map(r.hub.wire.filter(w => w.call === 'pushDocUpdates').map(w => [w.docId, w.updates]));
    expect(byDoc.get(LAYER_A)).toEqual(['01']);
    expect(byDoc.get(LAYER_NEW)).toEqual(['02', '03']);
    expect(r.hub.docs.get(LAYER_A)!.length).toBe(4);
    expect(r.hub.docs.get(LAYER_NEW)!.length).toBe(3);
  });

  it('treats the layers of two items as unrelated documents, and a purge takes only its own', async () => {
    const r = await synced();
    await r.replica.applyFeedPage(page([entry(90, 'item', 'f2'), entry(91, 'attachment', 'att9')]), { items: [hubItem('f2')], attachments: [pdfAttachment('att9', 'f2')] });
    const other = pdfAnnotationsDocId('att9', SHA_A);
    await r.replica.appendLocalUpdate(target(LAYER_A), bytes(1));
    await r.replica.appendLocalUpdate(target(other, 'f2'), bytes(2));
    expect(await r.replica.docsWithPendingUpdates()).toEqual([{ docId: LAYER_A, itemId: 'f1', kind: 'pdf-annotations' }, { docId: other, itemId: 'f2', kind: 'pdf-annotations' }]);
    await r.replica.applyFeedPage(page([entry(92, 'item', 'f2', 'delete')]), {});
    expect((await docRows(r.db)).map(d => d.doc_id)).toEqual([LAYER_A]);
    expect(await r.replica.materializeDoc(target(other, 'f2'))).toBeNull();
    expect((await pendingRows(r.db)).map(p => p.doc_id)).toEqual([LAYER_A]);
  });

  it('refuses a layer address for another kind or an id that names no kind', async () => {
    const r = await synced();
    await expect(r.replica.appendLocalUpdate({ itemId: 'f1', docId: 'ink:f1' }, bytes(1))).rejects.toMatchObject({ code: 'invalid' });
    await expect(r.replica.appendLocalUpdate({ itemId: 'f1', docId: 'canvas:f2' }, bytes(1))).rejects.toMatchObject({ code: 'invalid' });
    expect(await count(r.db, 'doc_pending')).toBe(0);
  });
});

describe('a layer of a vault, unknown, removed or trashed item', () => {
  const vaultFile = { ...hubItem('v1'), type: 'secure-note' } as unknown as SaveSphereItem;

  it('never stores an update, a snapshot or a row for an unknown item, a vault item or an attachment this device does not hold', async () => {
    const r = await open(new Hub());
    const vaultLayer = pdfAnnotationsDocId('vatt', SHA_A);
    const applied = await r.replica.applyFeedPage(page([entry(1, 'item', 'v1'), entry(2, 'attachment', 'vatt'), entry(3, 'doc', vaultLayer, 'upsert', 4)]), { items: [vaultFile], attachments: [pdfAttachment('vatt', 'v1')] });
    expect(applied.refusedVault).toBe(1);
    expect(await r.replica.getItem('v1')).toBeNull();
    expect(await count(r.db, 'attachments')).toBe(0);
    // Android keeps no ownerless row: a layer announced for an attachment it does not hold is dropped (the viewer registers and pulls the layer when the PDF is opened).
    expect(await count(r.db, 'docs')).toBe(0);
    await expect(r.replica.appendLocalUpdate(target(vaultLayer, 'v1'), bytes(1))).rejects.toMatchObject({ code: 'unknown-item' });
    await expect(r.replica.appendLocalUpdate(target(pdfAnnotationsDocId('never', SHA_A), 'ghost'), bytes(1))).rejects.toMatchObject({ code: 'unknown-item' });
    await expect(r.replica.applyPulledUpdates(target(vaultLayer, 'v1'), [{ seq: 1, bytes: bytes(1) }], 1)).rejects.toMatchObject({ code: 'unknown-item' });
    await expect(r.replica.applyDocSnapshot(target(vaultLayer, 'v1'), bytes(1), 1)).rejects.toMatchObject({ code: 'unknown-item' });
    for (const table of ['docs', 'doc_updates', 'doc_pending']) expect(await count(r.db, table)).toBe(0);
    expect((await r.replica.planDocPulls()).pull).toEqual([]);
  });

  it('makes no document call for a vault layer across a whole run, and the ordinary layer beside it still syncs', async () => {
    const r = await synced();
    const vaultLayer = pdfAnnotationsDocId('vatt', SHA_A);
    // The Hub never feeds a vault item; a hostile or buggy feed that names its layer anyway is inert.
    r.hub.attachments.set('vatt', pdfAttachment('vatt', 'v1'));
    r.hub.addDocUpdates(vaultLayer, bytes(66));
    await r.replica.appendLocalUpdate(target(LAYER_A), bytes(1));
    r.hub.wire.length = 0;
    expect(await r.engine.syncOnce(run)).toMatchObject({ outcome: 'ok', docs: { skipped: 0 } });
    expect(r.hub.wire.filter(w => w.docId === vaultLayer)).toEqual([]);
    expect(r.hub.wire.filter(w => w.call === 'pushDocUpdates').map(w => w.docId)).toEqual([LAYER_A]);
    expect(await r.replica.materializeDoc(target(vaultLayer, 'v1'))).toBeNull();
  });

  it('drops the pending updates of a layer with its item on a purge, and nothing for it reaches the Hub afterwards', async () => {
    const r = await synced();
    await r.replica.appendLocalUpdate(target(LAYER_A), bytes(1));
    await r.replica.appendLocalUpdate(target(LAYER_A), bytes(2));
    r.hub.purgeItem('f1');
    r.hub.wire.length = 0;
    expect(await r.engine.syncOnce(run)).toMatchObject({ outcome: 'ok' });
    for (const table of ['docs', 'doc_updates', 'doc_pending']) expect(await count(r.db, table)).toBe(0);
    expect(r.hub.wire.filter(w => w.call === 'pushDocUpdates')).toEqual([]);
  });

  it('keeps syncing the layer of a trashed item (a trash is recoverable: no edit is lost) and keeps a layer under its item when only the attachment row is tombstoned', async () => {
    const r = await synced();
    r.hub.putItem({ ...hubItem('f1'), revision: 2, trashedAt: T0 });
    await r.replica.appendLocalUpdate(target(LAYER_A), bytes(1));
    await r.engine.syncOnce(run);
    expect((await r.replica.getItem('f1'))?.trashedAt).toBe(T0);
    expect(r.hub.docs.get(LAYER_A)!.map(hex)).toEqual(['01']);
    await r.replica.appendLocalUpdate(target(LAYER_A), bytes(2));
    await r.replica.applyFeedPage(page([entry(500, 'attachment', 'att1', 'delete')]), {});
    expect(await r.replica.materializeDoc(target(LAYER_A))).toMatchObject({ itemId: 'f1', pending: [expect.objectContaining({})] });
    await r.replica.applyFeedPage(page([entry(501, 'item', 'f1', 'delete')]), {});
    for (const table of ['docs', 'doc_updates', 'doc_pending']) expect(await count(r.db, table)).toBe(0);
  });
});

describe('document ceilings on a layer', () => {
  it('accepts an update of exactly 256 KiB, refuses one byte more or an empty one, and stores nothing for a refusal', async () => {
    const r = await synced();
    expect(await r.replica.appendLocalUpdate(target(LAYER_A), new Uint8Array(DOC_UPDATE_CEILING_BYTES).fill(1))).toMatchObject({ localId: 1, duplicate: false });
    await expect(r.replica.appendLocalUpdate(target(LAYER_A), new Uint8Array(DOC_UPDATE_CEILING_BYTES + 1))).rejects.toMatchObject({ code: 'update-too-large' });
    await expect(r.replica.appendLocalUpdate(target(LAYER_A), new Uint8Array(0))).rejects.toMatchObject({ code: 'invalid' });
    expect((await pendingRows(r.db)).map(p => p.local_id)).toEqual([1]);
    expect(await r.replica.appendLocalUpdate(target(LAYER_A), bytes(2))).toMatchObject({ localId: 2 });
    expect(DOC_UPDATE_CEILING_BYTES).toBe(256 * 1024);
    expect(DOC_STATE_CEILING_BYTES).toBe(4 * 1024 * 1024);
  });

  it('refuses a snapshot over 4 MiB and leaves the layer exactly as it was (a state of 4 MiB is accepted)', async () => {
    const r = await synced();
    await r.replica.applyPulledUpdates(target(LAYER_A), [{ seq: 1, bytes: bytes(1) }], 1);
    await r.replica.appendLocalUpdate(target(LAYER_A), bytes(2));
    await expect(r.replica.applyDocSnapshot(target(LAYER_A), new Uint8Array(DOC_STATE_CEILING_BYTES + 1), 1)).rejects.toMatchObject({ code: 'doc-too-large' });
    expect(await r.replica.materializeDoc(target(LAYER_A))).toMatchObject({ baseSeq: 0, snapshot: null, lastSeq: 1, updates: [expect.objectContaining({ seq: 1 })], pending: [expect.objectContaining({})] });
    await r.replica.applyDocSnapshot(target(LAYER_A), new Uint8Array(DOC_STATE_CEILING_BYTES), 1);
    expect((await r.replica.materializeDoc(target(LAYER_A)))!.snapshot!.byteLength).toBe(DOC_STATE_CEILING_BYTES);
  });

  it('rebases onto the Hub snapshot when a numbered update is over 256 KiB, instead of storing it', async () => {
    const r = await synced(h => h.addDocUpdates(LAYER_A, new Uint8Array(DOC_UPDATE_CEILING_BYTES + 1).fill(7)));
    expect(await count(r.db, 'doc_updates')).toBe(0);
    expect(await r.replica.materializeDoc(target(LAYER_A))).toMatchObject({ baseSeq: 1, lastSeq: 1, updates: [] });
    expect((await r.replica.materializeDoc(target(LAYER_A)))!.snapshot!.byteLength).toBe(DOC_UPDATE_CEILING_BYTES + 1);
  });

  it('skips a layer whose Hub state is over 4 MiB, records why on that layer only, and still syncs the others and keeps its pending edits', async () => {
    const att2 = bytes(4, 5);
    const r = await synced(h => h.putAttachment(pdfAttachment('att2', 'f1', att2), att2));
    const layerB = pdfAnnotationsDocId('att2', sha256Hex(att2));
    await r.replica.appendLocalUpdate(target(LAYER_A), bytes(2));
    r.hub.addDocUpdates(LAYER_A, bytes(1));
    r.hub.addDocUpdates(layerB, bytes(9));
    r.hub.snapshotBytes = log => (log.length > 0 && log[0]![0] === 1 ? new Uint8Array(DOC_STATE_CEILING_BYTES + 1) : Uint8Array.from(log.flatMap(u => [...u])));
    // The pending edit goes up first, so the Hub's log for LAYER_A is [1, 2]: pulling from 0 finds a gap only when the log is trimmed; force the rebase through an empty page.
    r.hub.pullDocUpdates = async (itemId, query) => {
      r.hub.wire.push({ call: 'pullDocUpdates', itemId, docId: query.docId });
      const log = r.hub.docs.get(query.docId ?? itemId) ?? [];
      return { updates: [], lastSeq: log.length, hasMore: false };
    };
    const status = await r.engine.syncOnce(run);
    expect(status.docs.skipped).toBeGreaterThanOrEqual(1);
    expect(status.outcome).not.toBe('blocked');
    expect((await r.replica.materializeDoc(target(LAYER_A)))!.snapshot).toBeNull();
    expect(await r.db.all('SELECT last_error FROM docs WHERE doc_id = ?', LAYER_A)).toEqual([{ last_error: 'doc-too-large' }]);
    expect((await r.replica.outbox()).docUpdates).toEqual({ pending: 0, inflight: 0, failed: 0 });
    // The other layer was rebased normally.
    expect((await r.replica.materializeDoc(target(layerB)))!.baseSeq).toBe(1);
  });
});
