import { afterEach, describe, expect, it } from 'vitest';
import type { SaveSphereReplicaOpResult } from '@dude-devtools/contracts/hub';
import { ReplicaError } from './replica-types.js';
import { FakeHub, T0, bytesOf, feedEntry, hubAttachment, hubItem, makeReplica, sha256Of } from './replica-fixtures.js';
import type { SaveSphereReplica } from './replica.js';

const closers: Array<() => void> = [];
afterEach(() => { while (closers.length > 0) closers.pop()?.(); });
function setup(): ReturnType<typeof makeReplica> {
  const made = makeReplica();
  closers.push(made.close);
  return made;
}
const page = (entries: ReturnType<typeof feedEntry>[], headSeq = entries.length === 0 ? 0 : entries[entries.length - 1].seq) => ({ entries, nextSeq: headSeq, headSeq });
const applied = (opId: string, type: string, status = 'applied', extra: object = {}): SaveSphereReplicaOpResult =>
  ({ opId, status: 'applied', appliedSeq: 10, outcome: { type, status, ...extra } }) as SaveSphereReplicaOpResult;
const opIdOf = (replica: SaveSphereReplica, at = 0): string => replica.listOps()[at].opId;

describe('feed apply', () => {
  it('stores upserts, advances the cursor in the same step and ignores a replay', () => {
    const { replica } = setup();
    const entities = {
      items: [hubItem('a', { title: 'Alpha', tags: ['x'], collectionIds: ['c1'] }), hubItem('f', { type: 'file', title: 'A file' })],
      collections: [{ id: 'c1', kind: 'notebook' as const, name: 'Work', parentId: null, sort: 0, revision: 1, createdAt: T0, updatedAt: T0, trashedAt: null }],
      tags: [{ id: 't1', name: 'x', createdAt: T0, itemCount: 1 }],
      links: [{ id: 'l1', kind: 'related' as const, source: 'manual' as const, fromItemId: 'a', fromBlockId: null, toItemId: 'f', toBlockId: null, targetText: null, label: 'see', createdAt: T0 }],
    };
    const entries = [feedEntry(1, 'item', 'a'), feedEntry(2, 'item', 'f'), feedEntry(3, 'collection', 'c1'), feedEntry(4, 'tag', 't1'), feedEntry(5, 'link', 'l1'), feedEntry(6, 'member', 'a:c1'), feedEntry(7, 'item-tag', 'a:t1')];
    expect(replica.feedRefs(entries).map((r) => `${r.kind}:${r.id}`).sort()).toEqual(['collection:c1', 'item:a', 'item:f', 'link:l1', 'tag:t1']);
    const first = replica.applyFeedPage(page(entries), entities);
    expect(first).toMatchObject({ applied: 7, tombstones: 0, refusedVault: 0, cursor: 7 });
    expect(replica.feedCursor()).toBe(7);
    expect(replica.getItem('a')).toMatchObject({ title: 'Alpha', tags: ['x'], collectionIds: ['c1'], syncState: 'synced', type: 'note' });
    expect(replica.getItem('f')?.type).toBe('file');
    expect(replica.listCollections()).toHaveLength(1);
    expect(replica.listTags()).toEqual([{ name: 'x', id: 't1', itemCount: 1 }]);
    expect(replica.backlinks('f')).toHaveLength(1);
    // The same page again: everything is at or below the cursor.
    expect(replica.feedRefs(entries)).toEqual([]);
    expect(replica.applyFeedPage(page(entries), {})).toMatchObject({ applied: 0, cursor: 7 });
    expect(replica.getItem('a')?.title).toBe('Alpha');
    expect(replica.state().headSeq).toBe(7);
  });

  it('applies tombstones: an item purge removes rows, passages, documents, links and blobs; a collection and a link tombstone remove theirs', () => {
    const { replica, blobs } = setup();
    const bytes = bytesOf(1, 2, 3, 4);
    const att = hubAttachment('att1', 'a', bytes);
    replica.applyFeedPage(page([feedEntry(1, 'item', 'a'), feedEntry(2, 'item', 'b'), feedEntry(3, 'attachment', 'att1'), feedEntry(4, 'collection', 'c1'), feedEntry(5, 'link', 'l1')]), {
      items: [hubItem('a', { collectionIds: ['c1'], tags: ['t'] }), hubItem('b')], attachments: [att],
      collections: [{ id: 'c1', kind: 'collection', name: 'C', parentId: null, sort: 0, revision: 1, createdAt: T0, updatedAt: T0, trashedAt: null }],
      links: [{ id: 'l1', kind: 'related', source: 'manual', fromItemId: 'b', fromBlockId: null, toItemId: 'a', toBlockId: null, targetText: null, label: null, createdAt: T0 }],
    });
    replica.appendLocalUpdate('a', bytesOf(9), { derived: { passages: [{ blockId: 'p1', kind: 'paragraph', text: 'unforgettable zebra' }], links: [] } });
    blobs.append(att.sha256, 0, bytes);
    blobs.commit(att.sha256, bytes.byteLength);
    replica.markBlobPresent(att.sha256);
    expect(replica.search('zebra').results).toHaveLength(1);
    expect(replica.readBlob(att.sha256)).toEqual(bytes);

    const result = replica.applyFeedPage(page([feedEntry(6, 'item', 'a', 'delete', 0), feedEntry(7, 'collection', 'c1', 'delete', 0), feedEntry(8, 'link', 'l1', 'delete', 0)]), {});
    expect(result.tombstones).toBe(3);
    expect(result.removedBlobs).toEqual([att.sha256]);
    expect(replica.getItem('a')).toBeNull();
    expect(replica.getItem('b')).not.toBeNull();
    expect(replica.search('zebra').results).toEqual([]);
    expect(replica.materializeDoc('a')).toBeNull();
    expect(replica.outbox().docUpdates.pending).toBe(0);
    expect(replica.listCollections()).toEqual([]);
    expect(replica.backlinks('a')).toEqual([]);
    expect(blobs.keys()).toEqual([]);
    expect(replica.readBlob(att.sha256)).toBeNull();
    expect((replica.db.prepare('SELECT COUNT(*) AS n FROM blobs').get() as { n: number }).n).toBe(0);
    expect((replica.db.prepare('SELECT COUNT(*) AS n FROM passages_fts WHERE passages_fts MATCH \'zebra\'').get() as { n: number }).n).toBe(0);
  });

  it('keeps a blob that another item still references when one item is purged', () => {
    const { replica, blobs } = setup();
    const bytes = bytesOf(5, 5, 5);
    replica.applyFeedPage(page([feedEntry(1, 'item', 'a'), feedEntry(2, 'item', 'b'), feedEntry(3, 'attachment', 'x1'), feedEntry(4, 'attachment', 'x2')]), {
      items: [hubItem('a'), hubItem('b')], attachments: [hubAttachment('x1', 'a', bytes), hubAttachment('x2', 'b', bytes)],
    });
    blobs.append(sha256Of(bytes), 0, bytes);
    blobs.commit(sha256Of(bytes), 3);
    replica.markBlobPresent(sha256Of(bytes));
    expect(replica.applyFeedPage(page([feedEntry(5, 'item', 'a', 'delete', 0)]), {}).removedBlobs).toEqual([]);
    expect(blobs.keys()).toEqual([sha256Of(bytes)]);
    expect(replica.applyFeedPage(page([feedEntry(6, 'item', 'b', 'delete', 0)]), {}).removedBlobs).toEqual([sha256Of(bytes)]);
  });

  it('refuses a vault-typed item the Hub should never send and stores nothing of it', () => {
    const { replica } = setup();
    const vault = { ...hubItem('v1'), type: 'secure-note' } as unknown as ReturnType<typeof hubItem>;
    const result = replica.applyFeedPage(page([feedEntry(1, 'item', 'v1'), feedEntry(2, 'item', 'ok'), feedEntry(3, 'doc', 'v1')]), { items: [vault, hubItem('ok')] });
    expect(result.refusedVault).toBe(1);
    expect(replica.getItem('v1')).toBeNull();
    expect(replica.getItem('ok')).not.toBeNull();
    expect(replica.counts().items).toBe(1);
    expect(replica.planDocPulls().snapshot).toEqual([{ itemId: 'ok', docId: 'note-body:ok', kind: 'note-body' }]);
  });

  it('records the document sequence a doc row announces and surfaces it to the pull plan', () => {
    const { replica } = setup();
    replica.applyFeedPage(page([feedEntry(1, 'item', 'a'), feedEntry(2, 'doc', 'a', 'upsert', 3)]), { items: [hubItem('a')] });
    expect(replica.planDocPulls()).toEqual({ pull: [{ itemId: 'a', docId: 'note-body:a', kind: 'note-body', afterSeq: 0 }], snapshot: [] });
  });

  it('keeps an unconfirmed local edit when the Hub moves the same item on, and rebases its revision and base onto the Hub row', () => {
    const { replica } = setup();
    replica.applyFeedPage(page([feedEntry(1, 'item', 'a')]), { items: [hubItem('a', { title: 'Old', tags: ['k'] })] });
    replica.editItem('a', { title: 'Mine' });
    replica.applyFeedPage(page([feedEntry(2, 'item', 'a', 'upsert', 4)]), { items: [hubItem('a', { title: 'Theirs', revision: 4, tags: ['k', 'z'], needsReview: true })] });
    const item = replica.getItem('a');
    expect(item).toMatchObject({ title: 'Mine', revision: 4, needsReview: true, syncState: 'pending' });
    const base = (replica.db.prepare('SELECT base_json FROM items WHERE item_id = ?').get('a') as { base_json: string }).base_json;
    expect(JSON.parse(base)).toMatchObject({ title: 'Theirs', tags: ['k', 'z'] });
  });
});

describe('local metadata edits and the outbox', () => {
  function seeded(): SaveSphereReplica {
    const { replica } = setup();
    replica.applyFeedPage(page([feedEntry(1, 'item', 'a')]), { items: [hubItem('a', { title: 'Old', revision: 3, tags: ['k'], collectionIds: ['c1'] })] });
    return replica;
  }

  it('writes an optimistic row and an outbox op with basedOnRevision and the confirmed base', () => {
    const replica = seeded();
    const item = replica.editItem('a', { title: 'New', tags: ['K ', 'new'] });
    expect(item).toMatchObject({ title: 'New', tags: ['k', 'new'], syncState: 'pending', revision: 3 });
    const [op] = replica.listOps();
    expect(op).toMatchObject({ state: 'pending', type: 'item.update', itemId: 'a' });
    expect(op.envelope.op).toMatchObject({ type: 'item.update', id: 'a', basedOnRevision: 3, patch: { title: 'New', tags: ['k', 'new'] }, base: { title: 'Old', tags: ['k'], collectionIds: ['c1'] } });
    expect(Object.keys((op.envelope.op as { patch: object }).patch).sort()).toEqual(['tags', 'title']);
    expect(replica.editItem('a', { title: 'New' }).syncState).toBe('pending');
    expect(replica.listOps()).toHaveLength(1);
  });

  it('folds further edits into the unsent update, but not into one already claimed', () => {
    const replica = seeded();
    replica.editItem('a', { title: 'One' });
    replica.editItem('a', { pinned: true });
    expect(replica.listOps()).toHaveLength(1);
    expect((replica.listOps()[0].envelope.op as { patch: object }).patch).toEqual({ title: 'One', pinned: true });
    expect(replica.claimOps()).toHaveLength(1);
    expect(replica.listOps()[0].state).toBe('inflight');
    replica.editItem('a', { archived: true });
    expect(replica.listOps().map((o) => o.state)).toEqual(['inflight', 'pending']);
    // base stays the Hub-confirmed state from before the FIRST edit.
    expect((replica.listOps()[1].envelope.op as { base: { title: string } }).base.title).toBe('Old');
  });

  it('releases an interrupted claim and resends the same opId', () => {
    const replica = seeded();
    replica.editItem('a', { title: 'One' });
    const claimed = replica.claimOps();
    expect(replica.claimOps()).toEqual([]);
    expect(replica.recoverInflight()).toBe(1);
    expect(replica.claimOps()[0].opId).toBe(claimed[0].opId);
  });

  it('createItem queues item.create, folds later edits into it and refuses files and vault types', () => {
    const { replica } = setup();
    const made = replica.createItem({ type: 'note', title: 'Draft', tags: ['Idea'] });
    expect(made).toMatchObject({ title: 'Draft', tags: ['idea'], syncState: 'pending', revision: 1, type: 'note' });
    replica.editItem(made.id, { title: 'Final' });
    expect(replica.listOps()).toHaveLength(1);
    expect(replica.listOps()[0].envelope.op).toMatchObject({ type: 'item.create', id: made.id, itemType: 'note', title: 'Final' });
    for (const type of ['secure-note', 'credential', 'id-record']) expect(() => replica.createItem({ type })).toThrow(expect.objectContaining({ code: 'vault-type' }));
    expect(() => replica.createItem({ type: 'file' })).toThrow(ReplicaError);
    expect(() => replica.createItem({ type: 'note', title: 'x'.repeat(301) })).toThrow(expect.objectContaining({ code: 'limit' }));
    expect(replica.counts().items).toBe(1);
  });

  it('queueOp takes collection, tag and link operations but refuses item operations and vault creates', () => {
    const { replica } = setup();
    expect(replica.queueOp({ type: 'collection.create', id: 'c9', name: 'New' })).toBeTruthy();
    expect(replica.queueOp({ type: 'tag.add', itemId: 'a', name: 'x' })).toBeTruthy();
    expect(replica.listOps().map((o) => o.itemId)).toEqual([null, 'a']);
    expect(() => replica.queueOp({ type: 'item.create', id: 'v', itemType: 'credential' })).toThrow(expect.objectContaining({ code: 'vault-type' }));
    expect(() => replica.queueOp({ type: 'item.create', id: 'v', itemType: 'file' })).toThrow(ReplicaError);
    expect(() => replica.queueOp({ type: 'item.trash', id: 'a' })).toThrow(ReplicaError);
  });

  it('applied, merged and unchanged outcomes acknowledge the op and mark a quiet item synced', () => {
    const replica = seeded();
    for (const status of ['applied', 'merged', 'unchanged']) {
      replica.editItem('a', { title: `T-${status}` });
      const id = replica.claimOps()[0].opId;
      const summary = replica.applyOpResults([applied(id, 'item.update', status)]);
      expect(summary.applied).toBe(1);
      expect(replica.listOps().find((o) => o.opId === id)).toMatchObject({ state: 'acked', status });
      expect(replica.getItem('a')?.syncState).toBe('synced');
    }
  });

  it('a conflict-copied outcome is kept as a conflict with the copy id; a deleted-edit outcome too', () => {
    const replica = seeded();
    replica.editItem('a', { title: 'X' });
    const first = replica.claimOps()[0].opId;
    const s1 = replica.applyOpResults([applied(first, 'item.update', 'conflict-copied', { conflictCopyId: 'copy-1' })]);
    expect(s1).toMatchObject({ conflicts: 1, conflictCopyIds: ['copy-1'] });
    replica.editItem('a', { title: 'Y' });
    const second = replica.claimOps()[0].opId;
    replica.applyOpResults([applied(second, 'item.update', 'applied', { deletedEdit: true })]);
    expect(replica.listOps(['conflict']).map((o) => ({ s: o.status, c: o.conflictCopyId, d: o.deletedEdit }))).toEqual([
      { s: 'conflict-copied', c: 'copy-1', d: false }, { s: 'applied', c: null, d: true },
    ]);
    // The Hub's truth arrives through the feed afterwards (the copy is an ordinary needs-review item).
    replica.applyFeedPage(page([feedEntry(2, 'item', 'a', 'upsert', 6), feedEntry(3, 'item', 'copy-1')]), {
      items: [hubItem('a', { title: 'Y', revision: 6, trashedAt: T0, deletedEdit: true, needsReview: true }), hubItem('copy-1', { needsReview: true, conflictOf: 'a', title: 'X' })],
    });
    expect(replica.needsReview().map((i) => i.id).sort()).toEqual(['a', 'copy-1']);
    expect(replica.dismissOp(first)).toBe(true);
    expect(replica.listOps(['conflict'])).toHaveLength(1);
  });

  it('a duplicate answer acknowledges; an unknown op id is counted and ignored', () => {
    const replica = seeded();
    replica.editItem('a', { pinned: true });
    const id = replica.claimOps()[0].opId;
    const summary = replica.applyOpResults([{ opId: id, status: 'duplicate', appliedSeq: 4 }, { opId: 'ghost', status: 'duplicate', appliedSeq: 1 }]);
    expect(summary).toMatchObject({ duplicates: 1, unknown: 1 });
    expect(replica.listOps()[0]).toMatchObject({ state: 'acked', status: 'duplicate', appliedSeq: 4 });
  });

  it('a rejected edit reverts the optimistic row to the confirmed state and stays visible until dismissed', () => {
    const replica = seeded();
    replica.editItem('a', { title: 'Nope', tags: ['gone'] });
    const id = replica.claimOps()[0].opId;
    replica.applyOpResults([{ opId: id, status: 'rejected', reason: 'stale-revision', message: 'The revision moved.' }]);
    expect(replica.getItem('a')).toMatchObject({ title: 'Old', tags: ['k'], syncState: 'synced' });
    expect(replica.listOps(['rejected'])[0]).toMatchObject({ reason: 'stale-revision', message: 'The revision moved.' });
    expect(replica.outbox().ops.rejected).toBe(1);
    replica.dismissOp(id);
    expect(replica.listOps()).toEqual([]);
  });

  it('a rejected create keeps the local item flagged failed; dismissing it discards the item and its pending document edits', () => {
    const { replica } = setup();
    const made = replica.createItem({ type: 'note', title: 'Mine' });
    replica.appendLocalUpdate(made.id, bytesOf(1, 2));
    const id = replica.claimOps()[0].opId;
    replica.applyOpResults([{ opId: id, status: 'rejected', reason: 'limit-exceeded', message: 'Too many.' }]);
    expect(replica.getItem(made.id)?.syncState).toBe('failed');
    replica.dismissOp(id);
    expect(replica.getItem(made.id)).toBeNull();
    expect(replica.outbox().docUpdates.pending).toBe(0);
  });

  it('a purge tombstone turns the item\'s unsent operations into rejected records instead of losing them silently', () => {
    const replica = seeded();
    replica.editItem('a', { title: 'Late' });
    replica.applyFeedPage(page([feedEntry(2, 'item', 'a', 'delete', 0)]), {});
    expect(replica.listOps()[0]).toMatchObject({ state: 'rejected', reason: 'not-found' });
  });

  it('a purge tombstone also drops the finished operation history of the item, which carries its title and tags (Milestone 879)', () => {
    const { replica } = setup();
    replica.createItem({ id: 'doomed', type: 'note', title: 'Secret plan title', tags: ['private-tag'] });
    replica.applyOpResults([applied(opIdOf(replica), 'item.create')]);
    replica.editItem('doomed', { title: 'Renamed secret' });
    replica.applyOpResults([applied(opIdOf(replica, 1), 'item.update', 'conflict-copied', { conflictCopyId: 'copy-1' })]);
    expect(replica.listOps().map((o) => o.state)).toEqual(['acked', 'conflict']);
    replica.applyFeedPage(page([feedEntry(1, 'item', 'doomed', 'delete', 0)]), {});
    expect(replica.listOps()).toEqual([]);
    expect(JSON.stringify(replica.db.prepare('SELECT envelope FROM outbox_ops').all())).not.toMatch(/secret|private-tag/i);
  });

  it('syncs end to end against the fake Hub op handler', async () => {
    const replica = seeded();
    const hub = new FakeHub();
    hub.addItem(hubItem('a', { title: 'Old', revision: 3 }));
    replica.editItem('a', { title: 'Via hub' });
    const ops = replica.claimOps();
    const response = await hub.pushOps(ops);
    replica.applyOpResults(response.results);
    expect(replica.listOps()[0].state).toBe('acked');
  });
});
