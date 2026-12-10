import { afterEach, describe, expect, it } from 'vitest';
import type { SaveSphereReplicaOpResult } from '@dude-devtools/contracts/hub';
import { FakeHub, T0, feedEntry, hubBookmark, hubItem, makeReplica } from './replica-fixtures.js';
import { createReplicaSyncDriver } from './replica-sync.js';
import type { SaveSphereReplica } from './replica.js';

const closers: Array<() => void> = [];
afterEach(() => { while (closers.length > 0) closers.pop()?.(); });
function setup(): ReturnType<typeof makeReplica> {
  const made = makeReplica();
  closers.push(made.close);
  return made;
}
const page = (entries: ReturnType<typeof feedEntry>[]) => ({ entries, nextSeq: entries[entries.length - 1].seq, headSeq: entries[entries.length - 1].seq });
const INBOXED = { inboxAt: '2026-12-05T08:00:00.000Z', inboxReason: 'capture' as const, snoozedUntil: null };
const rejected = (opId: string): SaveSphereReplicaOpResult => ({ opId, status: 'rejected', reason: 'invalid', message: 'No.' }) as SaveSphereReplicaOpResult;

describe('the bookmark feed kind (PD-182, Milestone 898)', () => {
  it('asks for the bookmark row by item id and stores it beside the item', () => {
    const { replica } = setup();
    const entries = [feedEntry(1, 'item', 'b1'), feedEntry(2, 'bookmark', 'b1')];
    expect(replica.feedRefs(entries).map((r) => `${r.kind}:${r.id}`).sort()).toEqual(['bookmark:b1', 'item:b1']);
    const bookmark = hubBookmark('b1', { siteName: 'Example', fetchState: 'done', finalUrl: 'https://example.com/final', fetchedAt: T0, iconSha256: 'a'.repeat(64) });
    const result = replica.applyFeedPage(page(entries), { items: [hubItem('b1', { type: 'bookmark', title: 'A page', ...INBOXED })], bookmarks: [bookmark] });
    expect(result).toMatchObject({ applied: 2, refusedVault: 0 });
    expect(replica.getItem('b1')).toMatchObject({ type: 'bookmark', title: 'A page', syncState: 'synced', ...INBOXED });
    expect(replica.getBookmark('b1')).toEqual(bookmark);
    expect(replica.listItems({ type: 'bookmark' }).map((i) => i.id)).toEqual(['b1']);
    expect(replica.getBookmark('missing')).toBeNull();
    // A replay is at or below the cursor.
    expect(replica.feedRefs(entries)).toEqual([]);
  });

  it('moves the URL fields without touching the item row, and drops a row for an item it does not hold', () => {
    const { replica } = setup();
    replica.applyFeedPage(page([feedEntry(1, 'item', 'b1', 'upsert', 4), feedEntry(2, 'bookmark', 'b1', 'upsert', 4)]), { items: [hubItem('b1', { type: 'bookmark', revision: 4 })], bookmarks: [hubBookmark('b1')] });
    const before = replica.getItem('b1');
    replica.applyFeedPage(page([feedEntry(3, 'bookmark', 'b1', 'upsert', 4), feedEntry(4, 'bookmark', 'ghost', 'upsert', 1)]), {
      bookmarks: [hubBookmark('b1', { fetchState: 'failed', fetchError: 'timeout', archiveState: 'refused', archiveError: 'needs-js-runtime' }), hubBookmark('ghost')],
    });
    expect(replica.getBookmark('b1')).toMatchObject({ fetchState: 'failed', fetchError: 'timeout', archiveState: 'refused', archiveError: 'needs-js-runtime' });
    expect(replica.getItem('b1')).toEqual(before);
    expect(replica.getBookmark('ghost')).toBeNull();
  });

  it('refuses a bookmark row for an item that is not a bookmark, and an item purge removes the row', () => {
    const { replica } = setup();
    replica.applyFeedPage(page([feedEntry(1, 'item', 'n1'), feedEntry(2, 'bookmark', 'n1'), feedEntry(3, 'item', 'b1'), feedEntry(4, 'bookmark', 'b1')]), {
      items: [hubItem('n1'), hubItem('b1', { type: 'bookmark' })], bookmarks: [hubBookmark('n1'), hubBookmark('b1')],
    });
    expect(replica.getBookmark('n1')).toBeNull();
    expect(replica.getBookmark('b1')).not.toBeNull();
    replica.applyFeedPage(page([feedEntry(5, 'item', 'b1', 'delete', 0)]), {});
    expect(replica.getItem('b1')).toBeNull();
    expect(replica.getBookmark('b1')).toBeNull();
  });

  it('keeps a document for a bookmark (its own notes) like a note', () => {
    const { replica } = setup();
    replica.applyFeedPage(page([feedEntry(1, 'item', 'b1'), feedEntry(2, 'doc', 'b1', 'upsert', 3)]), { items: [hubItem('b1', { type: 'bookmark' })] });
    replica.appendLocalUpdate('b1', Uint8Array.from([1, 2]), { derived: { passages: [{ blockId: 'p', kind: 'paragraph', text: 'my remark about this link' }], links: [] } });
    expect(replica.search('remark').results.map((h) => h.item.id)).toEqual(['b1']);
  });

  it('syncs through the driver: a fetch result arrives with no item revision change', async () => {
    const made = setup();
    const hub = new FakeHub();
    made.replica.markEnabled();
    made.replica.markConfirmed();
    const driver = createReplicaSyncDriver({ replica: made.replica, hub, now: () => new Date(T0) });
    hub.addBookmark(hubItem('b1', { title: 'Example' }));
    expect(await driver.syncOnce()).toMatchObject({ outcome: 'ok' });
    expect(made.replica.getBookmark('b1')).toMatchObject({ fetchState: 'pending' });
    const revision = made.replica.getItem('b1')?.revision;
    hub.updateBookmark('b1', { fetchState: 'done', siteName: 'Example site' });
    expect(await driver.syncOnce()).toMatchObject({ outcome: 'ok' });
    expect(made.replica.getBookmark('b1')).toMatchObject({ fetchState: 'done', siteName: 'Example site' });
    expect(made.replica.getItem('b1')?.revision).toBe(revision);
  });
});

describe('the inbox fields (PD-183, Milestone 898)', () => {
  const seed = (replica: SaveSphereReplica, id = 'a', extra: Parameters<typeof hubItem>[1] = INBOXED): void => {
    const seq = replica.feedCursor() + 1;
    replica.applyFeedPage(page([feedEntry(seq, 'item', id)]), { items: [hubItem(id, extra)] });
  };

  it('stores the Hub inbox state, and a later Hub row replaces it', () => {
    const { replica } = setup();
    seed(replica);
    expect(replica.getItem('a')).toMatchObject(INBOXED);
    replica.applyFeedPage({ entries: [feedEntry(2, 'item', 'a', 'upsert', 2)], nextSeq: 2, headSeq: 2 }, { items: [hubItem('a', { revision: 2, inboxAt: null, inboxReason: null, snoozedUntil: null })] });
    expect(replica.getItem('a')).toMatchObject({ inboxAt: null, inboxReason: null, snoozedUntil: null });
    // A Hub that predates the fields (they are optional on the wire) means "not in the inbox".
    replica.applyFeedPage({ entries: [feedEntry(3, 'item', 'a', 'upsert', 3)], nextSeq: 3, headSeq: 3 }, { items: [hubItem('a', { revision: 3 })] });
    expect(replica.getItem('a')).toMatchObject({ inboxAt: null, inboxReason: null, snoozedUntil: null });
  });

  it('leaves the inbox offline: the row changes and one item.update carries only inboxAt null', () => {
    const { replica } = setup();
    seed(replica, 'a', { ...INBOXED, snoozedUntil: '2026-12-20T00:00:00.000Z' });
    const item = replica.editItem('a', { inboxAt: null });
    expect(item).toMatchObject({ inboxAt: null, inboxReason: null, snoozedUntil: null, syncState: 'pending' });
    const ops = replica.listOps();
    expect(ops).toHaveLength(1);
    expect(ops[0].envelope.op).toMatchObject({ type: 'item.update', id: 'a', basedOnRevision: 1, patch: { inboxAt: null } });
    expect(Object.keys((ops[0].envelope.op as { patch: object }).patch)).toEqual(['inboxAt']);
    expect((ops[0].envelope.op as { base: object }).base).not.toHaveProperty('inbox');
  });

  it('snoozes and unsnoozes an item that is in the inbox, and ignores a snooze for one that is not', () => {
    const { replica } = setup();
    seed(replica);
    expect(replica.editItem('a', { snoozedUntil: '2026-12-20T09:00:00Z' }).snoozedUntil).toBe('2026-12-20T09:00:00.000Z');
    expect(replica.editItem('a', { snoozedUntil: null }).snoozedUntil).toBeNull();
    expect(replica.listOps()).toHaveLength(2);
    seed(replica, 'b', { inboxAt: null });
    const outsider = replica.editItem('b', { snoozedUntil: '2026-12-20T09:00:00Z' });
    expect(outsider.snoozedUntil).toBeNull();
    expect(replica.listOps()).toHaveLength(2);
  });

  it('re-enters the inbox with a reason, already snoozed when asked', () => {
    const { replica } = setup();
    seed(replica, 'a', { inboxAt: null });
    const item = replica.editItem('a', { inboxAt: '2026-12-06T12:00:00Z', inboxReason: 'duplicate', snoozedUntil: '2026-12-30T00:00:00Z' });
    expect(item).toMatchObject({ inboxAt: '2026-12-06T12:00:00.000Z', inboxReason: 'duplicate', snoozedUntil: '2026-12-30T00:00:00.000Z' });
    expect(replica.listOps()[0].envelope.op).toMatchObject({ patch: { inboxAt: '2026-12-06T12:00:00.000Z', inboxReason: 'duplicate', snoozedUntil: '2026-12-30T00:00:00.000Z' } });
  });

  it('refuses the shapes the Hub refuses, without writing anything', () => {
    const { replica } = setup();
    seed(replica);
    const bad = [
      { inboxAt: '2026-12-06T12:00:00Z' },
      { inboxAt: null, inboxReason: 'capture' as const },
      { inboxAt: null, snoozedUntil: '2026-12-30T00:00:00Z' },
      { inboxReason: 'capture' as const },
      { inboxAt: 'not a date', inboxReason: 'capture' as const },
      { snoozedUntil: 'tomorrow' },
      { inboxAt: '2026-12-06T12:00:00Z', inboxReason: 'bogus' as never },
    ];
    for (const patch of bad) expect(() => replica.editItem('a', patch), JSON.stringify(patch)).toThrow(expect.objectContaining({ code: 'invalid' }));
    expect(replica.listOps()).toEqual([]);
    expect(replica.getItem('a')).toMatchObject(INBOXED);
  });

  it('is last-writer-wins: an item that entered the inbox after the edit is left alone', () => {
    const { replica } = setup();
    seed(replica, 'a', { inboxAt: '2026-12-09T00:00:00.000Z', inboxReason: 'duplicate' });
    // The replica clock is T0 (2026-12-06), before the item's newest entry.
    expect(replica.editItem('a', { inboxAt: null }).inboxAt).toBe('2026-12-09T00:00:00.000Z');
    expect(replica.listOps()).toEqual([]);
  });

  it('leaves the inbox implicitly when a tag or collection is added or the item is archived, with no inbox field on the wire', () => {
    const { replica } = setup();
    seed(replica, 'a');
    seed(replica, 'b');
    seed(replica, 'c');
    expect(replica.editItem('a', { tags: ['plan'] })).toMatchObject({ inboxAt: null, inboxReason: null });
    expect(replica.editItem('b', { collectionIds: ['c1'] }).inboxAt).toBeNull();
    expect(replica.editItem('c', { archived: true }).inboxAt).toBeNull();
    for (const op of replica.listOps()) expect(Object.keys((op.envelope.op as { patch: object }).patch).some((k) => k.startsWith('inbox') || k === 'snoozedUntil')).toBe(false);
    // Removing a tag, or only retitling, keeps the item where it is.
    seed(replica, 'd');
    expect(replica.editItem('d', { title: 'Renamed' }).inboxAt).not.toBeNull();
  });

  it('trashing takes the item out of the inbox and skips inbox edits on a trashed item', () => {
    const { replica } = setup();
    seed(replica);
    expect(replica.trashItem('a')).toMatchObject({ inboxAt: null, inboxReason: null });
    expect(replica.editItem('a', { inboxAt: '2026-12-06T12:00:00Z', inboxReason: 'capture' }).inboxAt).toBeNull();
    expect(replica.listOps().map((o) => o.type)).toEqual(['item.trash']);
  });

  it('puts the inbox back when the Hub refuses the edit', () => {
    const { replica } = setup();
    seed(replica);
    replica.editItem('a', { inboxAt: null });
    const [op] = replica.claimOps();
    replica.applyOpResults([rejected(op.opId)]);
    expect(replica.getItem('a')).toMatchObject({ ...INBOXED, syncState: 'synced' });
  });

  it('keeps an unconfirmed local inbox choice when the Hub row for the item arrives, and takes the Hub state as the new base', () => {
    const { replica } = setup();
    seed(replica);
    replica.editItem('a', { inboxAt: null });
    replica.applyFeedPage({ entries: [feedEntry(2, 'item', 'a', 'upsert', 2)], nextSeq: 2, headSeq: 2 }, { items: [hubItem('a', { revision: 2, inboxAt: '2026-12-05T09:00:00.000Z', inboxReason: 'duplicate' })] });
    expect(replica.getItem('a')).toMatchObject({ inboxAt: null, revision: 2, syncState: 'pending' });
    const [op] = replica.claimOps();
    replica.applyOpResults([rejected(op.opId)]);
    expect(replica.getItem('a')).toMatchObject({ inboxAt: '2026-12-05T09:00:00.000Z', inboxReason: 'duplicate' });
  });

  it('does not fold an inbox edit into an older operation, and folds a later retitle into the pending update', () => {
    const { replica } = setup();
    seed(replica);
    replica.editItem('a', { title: 'One' });
    replica.editItem('a', { inboxAt: null });
    replica.editItem('a', { title: 'Two' });
    const ops = replica.listOps();
    expect(ops).toHaveLength(2);
    expect(ops[0].envelope.op).toMatchObject({ patch: { title: 'One' } });
    expect(ops[1].envelope.op).toMatchObject({ patch: { inboxAt: null, title: 'Two' } });
  });
});
