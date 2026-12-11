import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { HubClient } from '@dude-devtools/api-client';
import type { SaveSphereItem, SaveSphereReplicaPreview, SaveSphereReplicaState } from '@dude-devtools/contracts/hub';
import { migrateMobileDatabase } from '../storage/migrations';
import type { SqlConnection, SqlDatabase, SqlValue } from '../storage/sql';
import type { BlobFileStore } from './file-store';
import { createSaveSphereRuntime, sqlMetadata, type SaveSphereRuntime } from './runtime';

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

const T0 = '2026-12-06T10:00:00.000Z';
const A = { environmentId: 'env-a', deviceId: 'dev-a', hubInstanceId: 'hub-a' };
const hubItem = (id: string): SaveSphereItem => ({
  id, type: 'note', title: `Item ${id}`, pinned: false, archived: false, needsReview: false, trashedAt: null, purgeEligible: false, revision: 1,
  createdAt: T0, updatedAt: T0, collectionIds: [], tags: [], deletedEdit: false, conflictOf: null, createdByDevice: null,
});
const preview = (budgetBytes = 2 * 1024 ** 3): SaveSphereReplicaPreview => ({
  platform: 'android', budgetBytes, defaultBudgetBytes: budgetBytes, minBudgetBytes: 256 * 1024 ** 2, maxBudgetBytes: 1024 ** 4, vaultExcluded: true,
  counts: { items: 1, notes: 1, files: 0, trashedItems: 0, collections: 0, tags: 0, links: 0, attachments: 0 }, documentBytes: 10, attachmentBytes: 0, metadataBytesEstimate: 5,
  requiredBytes: 15, totalBytes: 15, fits: true, allFits: true, overByBytes: 0, attachmentsFitCount: 0, attachmentsFitBytes: 0, headSeq: 1,
});
const state = (enabled: boolean, confirmed: boolean): SaveSphereReplicaState => ({ enabled, confirmed, confirmedAt: null, platform: 'android', budgetBytes: 2 * 1024 ** 3, usedBytes: 0, lastSeq: 0, lastSyncedAt: null, headSeq: 0 });

const opened: NodeSql[] = [];
afterEach(async () => { for (const db of opened.splice(0)) { try { await db.close(); } catch { /* closed */ } } });

function rig(file?: string, existing?: NodeSql) {
  const log: string[] = [];
  const db = existing ?? new NodeSql(file);
  if (existing === undefined) opened.push(db);
  const files = {
    delete: async () => undefined, partialSize: async () => 0, append: async () => undefined, readPartial: async () => new Uint8Array(0), commit: async () => undefined,
    discardPartial: async () => undefined, uriOf: async () => null, has: async () => false, read: async () => null, deleteAll: async () => { log.push('files.deleteAll'); },
  } satisfies BlobFileStore;
  let hubFails = false;
  const api = {
    saveSphereReplicaEnable: async () => { log.push('hub.enable'); return state(true, false); },
    saveSphereReplicaPreview: async () => { log.push('hub.preview'); return preview(); },
    saveSphereReplicaConfirm: async (_t: string, body?: { budgetBytes?: number }) => { log.push(`hub.confirm ${body?.budgetBytes}`); return state(true, true); },
    saveSphereReplicaSetBudget: async (_t: string, body: { budgetBytes?: number }) => { log.push(`hub.setBudget ${body.budgetBytes}`); return { budgetBytes: body.budgetBytes }; },
    saveSphereReplicaDisable: async () => { log.push('hub.disable'); if (hubFails) throw new Error('offline'); return state(false, false); },
  } as unknown as HubClient;
  const session = { withToken: async <T,>(fn: (client: HubClient, token: string) => Promise<T>) => fn(api, 'token') };
  const make = async (): Promise<SaveSphereRuntime> => {
    if (existing === undefined) await migrateMobileDatabase(db);
    return createSaveSphereRuntime({ db, files, now: () => new Date(T0), newId: (() => { let n = 0; return () => `id-${++n}`; })() });
  };
  return { db, log, session, make, failHub: () => { hubFails = true; } };
}

describe('SaveSphere runtime: binding, category, and the owner flow', () => {
  it('stores the binding on first attach, keeps the copy for the same Hub and wipes it when the Hub changes', async () => {
    const r = rig(); const runtime = await r.make();
    expect(await runtime.attach({ session: r.session, binding: A })).not.toBeNull();
    await runtime.replica.applyFeedPage({ entries: [{ seq: 1, entityKind: 'item', entityId: 'a', op: 'upsert', revision: 1 }], nextSeq: 1, headSeq: 1 }, { items: [hubItem('a')] });
    await runtime.attach({ session: r.session, binding: A });
    expect((await runtime.replica.counts()).items).toBe(1);
    expect(r.log).not.toContain('files.deleteAll');
    await runtime.attach({ session: r.session, binding: { ...A, hubInstanceId: 'hub-b' } });
    expect((await runtime.replica.counts()).items).toBe(0);
    expect(r.log).toContain('files.deleteAll');
    expect(await sqlMetadata(r.db).read('savesphere_binding')).toBe(JSON.stringify(['env-a', 'dev-a', 'hub-b']));
  });

  it('wipes the copy and the category when the enrollment goes away, but does nothing on a boot with nothing stored', async () => {
    const r = rig(); const runtime = await r.make();
    expect(await runtime.attach(null)).toBeNull();
    expect(r.log).toEqual([]);
    await runtime.attach({ session: r.session, binding: A });
    await runtime.beginEnable();
    await runtime.replica.createItem({ type: 'note', title: 'unsent' });
    expect(await runtime.attach(null)).toBeNull();
    expect(r.log).toContain('files.deleteAll');
    expect((await runtime.replica.counts()).items).toBe(0);
    expect(await runtime.categoryOn()).toBe(false);
    expect(await sqlMetadata(r.db).read('savesphere_binding')).toBeNull();
    expect(runtime.engine()).toBeNull();
  });

  it('turns the category on and flushes the Hub report BEFORE it asks the Hub to enable, then previews; the choice survives a restart', async () => {
    const r = rig(); const runtime = await r.make();
    await runtime.attach({ session: r.session, binding: A });
    runtime.bindDriver({ flushConsent: async () => { r.log.push('report'); }, syncNow: async () => undefined });
    const shown = await runtime.beginEnable();
    expect(r.log.filter(l => l !== 'files.deleteAll')).toEqual(['report', 'hub.enable', 'hub.preview']);
    expect(shown.fits).toBe(true);
    expect(await runtime.categoryOn()).toBe(true);
    expect((await runtime.replica.state()).enabled).toBe(true);
    expect((await runtime.replica.state()).confirmed).toBe(false);
    const again = await createSaveSphereRuntime({ db: r.db, files: { ...({} as BlobFileStore) } as BlobFileStore }).categoryOn();
    expect(again).toBe(true);
  });

  it('refuses to start without a device session', async () => {
    const r = rig(); const runtime = await r.make();
    await expect(runtime.beginEnable()).rejects.toMatchObject({ code: 'not-enrolled' });
    expect(await runtime.categoryOn()).toBe(false);
    await runtime.attach({ session: r.session, binding: A }); await runtime.attach(null);
    await expect(runtime.confirm(1)).rejects.toMatchObject({ code: 'not-enrolled' });
  });

  it('confirms with the budget on the Hub and here, and asks the driver for a round; setBudget does both too', async () => {
    const r = rig(); const runtime = await r.make();
    await runtime.attach({ session: r.session, binding: A });
    let syncs = 0;
    runtime.bindDriver({ flushConsent: async () => undefined, syncNow: async () => { syncs++; } });
    await runtime.beginEnable();
    await runtime.confirm(512 * 1024 ** 2);
    expect(r.log).toContain(`hub.confirm ${512 * 1024 ** 2}`);
    expect(await runtime.replica.state()).toMatchObject({ enabled: true, confirmed: true, budgetBytes: 512 * 1024 ** 2 });
    expect(syncs).toBe(1);
    await runtime.setBudget(1024 ** 3);
    expect(r.log).toContain(`hub.setBudget ${1024 ** 3}`);
    expect((await runtime.replica.state()).budgetBytes).toBe(1024 ** 3);
    expect(syncs).toBe(2);
    const snap = await runtime.snapshot();
    expect(snap).toMatchObject({ connected: true, categoryOn: true, hasLocalCopy: true });
  });

  it('turn off keeps the local copy (even when the Hub cannot be reached) and reports the category off', async () => {
    const r = rig(); const runtime = await r.make();
    await runtime.attach({ session: r.session, binding: A });
    let reports = 0;
    runtime.bindDriver({ flushConsent: async () => { reports++; }, syncNow: async () => undefined });
    await runtime.beginEnable(); await runtime.confirm(2 * 1024 ** 3);
    await runtime.replica.applyFeedPage({ entries: [{ seq: 1, entityKind: 'item', entityId: 'a', op: 'upsert', revision: 1 }], nextSeq: 1, headSeq: 1 }, { items: [hubItem('a')] });
    r.failHub();
    await runtime.turnOff();
    expect(await runtime.categoryOn()).toBe(false);
    expect(await runtime.replica.state()).toMatchObject({ enabled: false, confirmed: false });
    expect((await runtime.replica.counts()).items).toBe(1);
    expect(reports).toBe(2);
    expect(r.log).not.toContain('files.deleteAll');
  });

  it('delete local copy refuses while edits are unsent, then deletes everything, files included, when they are discarded', async () => {
    const r = rig(); const runtime = await r.make();
    await runtime.attach({ session: r.session, binding: A });
    await runtime.beginEnable(); await runtime.confirm(2 * 1024 ** 3);
    await runtime.replica.createItem({ type: 'note', title: 'unsent' });
    await expect(runtime.deleteLocalCopy()).rejects.toMatchObject({ code: 'pending-changes' });
    expect((await runtime.replica.counts()).items).toBe(1);
    expect(r.log).not.toContain('files.deleteAll');
    await runtime.deleteLocalCopy({ discardPending: true });
    expect((await runtime.replica.counts()).items).toBe(0);
    expect(r.log).toContain('files.deleteAll');
    expect(r.log).toContain('hub.disable');
    expect(await runtime.categoryOn()).toBe(false);
    expect(await runtime.replica.state()).toMatchObject({ enabled: false, confirmed: false, feedSeq: 0 });
  });
});
