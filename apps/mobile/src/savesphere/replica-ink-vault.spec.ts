import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { SaveSphereItem } from '@dude-devtools/contracts/hub';
import { migrateMobileDatabase } from '../storage/migrations';
import type { SqlConnection, SqlDatabase, SqlValue } from '../storage/sql';
import { createMobileReplica, type MobileReplica } from './replica';
import type { ReplicaFeedEntry } from './types';

/**
 * The vault-leak suite's Android half for handwriting (32-SS4, Milestone 975, PD-224, PD-232, PD-236): the derived-update path (`appendLocalUpdate` with `derived`, `replaceDerived`) refuses a vault item
 * and stores no `ink` passage, document row or pending update for it, whatever the WebView sends. The Hub never feeds a vault item; this proves the replica refuses one anyway.
 */
class NodeSql implements SqlDatabase {
  readonly db: DatabaseSync;
  private queue = Promise.resolve();
  constructor() { this.db = new DatabaseSync(':memory:'); }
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
const opened: NodeSql[] = [];
afterEach(async () => { for (const db of opened.splice(0)) { try { await db.close(); } catch { /* closed */ } } });
async function setup(): Promise<{ db: NodeSql; replica: MobileReplica }> {
  const db = new NodeSql(); opened.push(db); await migrateMobileDatabase(db);
  let n = 0;
  const replica = createMobileReplica({ db, now: () => new Date(T0), newId: () => `id-${String(++n).padStart(4, '0')}`, blobFiles: { delete: async () => undefined, partialSize: async () => 0 } });
  return { db, replica };
}
const hubItem = (id: string, overrides: Partial<SaveSphereItem> = {}): SaveSphereItem => ({
  id, type: 'note', title: `Item ${id}`, pinned: false, archived: false, needsReview: false, trashedAt: null, purgeEligible: false, revision: 1,
  createdAt: T0, updatedAt: T0, collectionIds: [], tags: [], deletedEdit: false, conflictOf: null, createdByDevice: null, ...overrides,
});
const VAULT_TYPES = ['credential', 'secure-note', 'id-record'] as const;
const vaultItem = (id: string, type: (typeof VAULT_TYPES)[number], revision = 1): SaveSphereItem => ({ ...hubItem(id), type, revision } as unknown as SaveSphereItem);
const entry = (seq: number, id: string, revision = 1): ReplicaFeedEntry => ({ seq, entityKind: 'item', entityId: id, op: 'upsert', revision });
const page = (entries: ReplicaFeedEntry[]) => ({ entries, nextSeq: entries.at(-1)?.seq ?? 0, headSeq: entries.at(-1)?.seq ?? 0 });
const bytes = (...v: number[]): Uint8Array => Uint8Array.from(v);
const MARK = 'vaultinkmarker';
const ink = (text = `${MARK} handwriting`) => ({ blockId: 'ink1', kind: 'ink', text });

describe('android replica: handwriting and the vault', () => {
  it('refuses every vault type in a feed page and every derived update for it (item id, document id and target object), storing no passage, document or pending update', async () => {
    const { db, replica } = await setup();
    const items = [hubItem('ok'), ...VAULT_TYPES.map((type) => vaultItem(`v-${type}`, type))];
    const applied = await replica.applyFeedPage(page(items.map((item, i) => entry(i + 1, item.id))), { items });
    expect(applied.refusedVault).toBe(VAULT_TYPES.length);
    for (const type of VAULT_TYPES) {
      const id = `v-${type}`;
      expect(await replica.getItem(id)).toBeNull();
      await expect(replica.appendLocalUpdate(id, bytes(1), { derived: { passages: [ink()], links: [] } })).rejects.toMatchObject({ code: 'unknown-item' });
      await expect(replica.appendLocalUpdate({ itemId: id, docId: `note-body:${id}` }, bytes(1), { derived: { passages: [ink()], links: [] } })).rejects.toMatchObject({ code: 'unknown-item' });
      await expect(replica.replaceDerived(id, { passages: [ink()], links: [] })).rejects.toMatchObject({ code: 'unknown-item' });
    }
    expect((await replica.search(MARK)).results).toEqual([]);
    for (const table of ['passages', 'docs', 'doc_updates', 'doc_pending']) expect(await db.first(`SELECT COUNT(*) AS n FROM ${table} WHERE item_id LIKE 'v-%'`), table).toEqual({ n: 0 });
    expect((await replica.search('Item')).results.map((r) => r.item.id)).toEqual(['ok']);
  });

  it('keeps an ordinary note searchable by its ink passage, and an item re-sent as a vault type is refused and does not become one', async () => {
    const { db, replica } = await setup();
    await replica.applyFeedPage(page([entry(1, 'a')]), { items: [hubItem('a')] });
    await replica.appendLocalUpdate('a', bytes(1), { derived: { passages: [{ ...ink('quokka itinerary'), blockId: 'ink9' }], links: [] } });
    expect((await replica.search('quokka')).results[0]?.snippet).toMatchObject({ blockId: 'ink9', kind: 'ink' });
    const moved = await replica.applyFeedPage(page([entry(2, 'a', 2)]), { items: [vaultItem('a', 'secure-note', 2)] });
    expect(moved.refusedVault).toBe(1);
    expect((await replica.getItem('a'))?.type).toBe('note');
    expect(await db.first("SELECT COUNT(*) AS n FROM items WHERE type NOT IN ('note', 'file', 'bookmark', 'canvas')")).toEqual({ n: 0 });
    await expect(replica.search('quokka', { type: 'credential' as never })).rejects.toMatchObject({ code: 'vault-type' });
  });
});
