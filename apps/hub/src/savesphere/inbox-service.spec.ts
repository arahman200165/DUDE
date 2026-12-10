import { afterEach, describe, expect, it } from 'vitest';
import { INBOX_TRIAGE_ACTIONS } from '@dude-devtools/savesphere';
import { SAVESPHERE_INBOX_LEAVE_ACTIONS, SAVESPHERE_INBOX_TRIAGE_ACTIONS } from '@dude-devtools/contracts/hub';
import { nextKey, openCaptureFixture } from './capture/capture-fixture.js';
import type { CaptureFixture } from './capture/capture-fixture.js';
import { OWNER_PRINCIPAL } from './attachments-fixture.js';
import { SaveSphereError } from './context.js';
import { INBOX_BULK_MAX } from './inbox-service.js';
import { DEVICE_A, DEVICE_B, OWNER } from './notes-fixture.js';
import { readFeed } from './change-feed.js';

const open: CaptureFixture[] = [];
const start = (): CaptureFixture => {
  const fx = openCaptureFixture();
  open.push(fx);
  return fx;
};
afterEach(() => { while (open.length > 0) open.pop()!.close(); });

const caller = { actor: OWNER, principal: OWNER_PRINCIPAL };
const stamp = (fx: CaptureFixture, ms = 0): string => new Date(fx.now() + ms).toISOString();
const refusal = (run: () => unknown): SaveSphereError => {
  try { run(); } catch (error) { if (error instanceof SaveSphereError) return error; throw error; }
  throw new Error('expected a refusal');
};
/** A text capture, one second after the last thing the fixture did. */
const note = (fx: CaptureFixture, text: string, channel: 'quick' | 'drop' | 'share-pwa' = 'quick'): string => {
  fx.advance();
  return fx.capture.capture({ idempotencyKey: nextKey(), channel, text }, caller).result.itemId;
};
const bookmark = (fx: CaptureFixture, url: string, channel: 'quick' | 'bookmarklet' = 'quick'): string => {
  fx.advance();
  return fx.capture.capture({ idempotencyKey: nextKey(), channel, url }, caller).result.itemId;
};
const ids = (fx: CaptureFixture, query: Parameters<CaptureFixture['inbox']['list']>[0] = {}): string[] => fx.inbox.list(query).entries.map((e) => e.item.id);
interface Row { inbox_at: string | null; inbox_reason: string | null; snoozed_until: string | null; revision: number; needs_review: number; deleted_edit: number; trashed_at: string | null; archived: number; updated_at: string }
const row = (fx: CaptureFixture, id: string): Row => fx.rows<Row>('SELECT inbox_at, inbox_reason, snoozed_until, revision, needs_review, deleted_edit, trashed_at, archived, updated_at FROM items WHERE id = ?', id)[0]!;
const feedKinds = (fx: CaptureFixture, afterSeq: number): string[] => readFeed(fx.db, afterSeq, 1000).entries.map((e) => `${e.entityKind}:${e.op}`);
const names = (prefix: string, n: number): string[] => Array.from({ length: n }, (_, i) => `${prefix}${i}`);

describe('inbox contract parity', () => {
  it('mirrors the portable triage actions', () => {
    expect([...SAVESPHERE_INBOX_LEAVE_ACTIONS]).toEqual([...INBOX_TRIAGE_ACTIONS]);
    expect(SAVESPHERE_INBOX_TRIAGE_ACTIONS.slice(0, 5)).toEqual([...INBOX_TRIAGE_ACTIONS]);
  });
});

describe('inbox list', () => {
  it('lists untriaged items newest first with type, channel, tab and date filters and keyset paging', () => {
    const fx = start();
    const a = note(fx, 'first note', 'drop');
    const b = bookmark(fx, 'https://example.test/one', 'bookmarklet');
    const c = note(fx, 'third note');
    const own = fx.items.create({ type: 'note', title: 'made in the app' }, OWNER); // skips the inbox (PD-183)

    expect(ids(fx)).toEqual([c, b, a]);
    expect(ids(fx)).not.toContain(own.id);
    expect(ids(fx, { type: 'bookmark' })).toEqual([b]);
    expect(ids(fx, { type: 'note' })).toEqual([c, a]);
    expect(ids(fx, { channel: 'drop' })).toEqual([a]);
    expect(ids(fx, { channel: 'bookmarklet' })).toEqual([b]);
    expect(ids(fx, { channel: 'teams' })).toEqual([]);
    expect(ids(fx, { from: row(fx, b).inbox_at!, to: row(fx, c).inbox_at! })).toEqual([b]);
    expect(ids(fx, { tab: 'duplicates' })).toEqual([]);

    const first = fx.inbox.list({ limit: 2 });
    expect(first.entries.map((e) => e.item.id)).toEqual([c, b]);
    expect(first.nextCursor).not.toBeNull();
    const second = fx.inbox.list({ limit: 2, cursor: first.nextCursor! });
    expect(second.entries.map((e) => e.item.id)).toEqual([a]);
    expect(second.nextCursor).toBeNull();

    const entry = fx.inbox.list({ type: 'bookmark' }).entries[0]!;
    expect(entry).toMatchObject({ channel: 'bookmarklet', seenAgainCount: 0, lastSeenAt: null, item: { inboxReason: 'capture' } });
    expect(entry.bookmark).toMatchObject({ itemId: b, url: 'https://example.test/one', fetchState: 'pending' });
    expect(fx.inbox.list({ type: 'note' }).entries[0]!.bookmark).toBeNull();

    expect(refusal(() => fx.inbox.list({ tab: 'nope' as never })).code).toBe('invalid');
    expect(refusal(() => fx.inbox.list({ type: 'secure-note' })).code).toBe('invalid');
    expect(refusal(() => fx.inbox.list({ channel: 'carrier-pigeon' })).code).toBe('invalid');
    expect(refusal(() => fx.inbox.list({ from: 'yesterday-ish' })).code).toBe('invalid');
    expect(refusal(() => fx.inbox.list({ cursor: 'not-a-cursor' })).code).toBe('invalid');
  });

  it('puts a repeated capture back with reason duplicate and the seen-again badge', () => {
    const fx = start();
    const original = bookmark(fx, 'https://again.example.net/x');
    fx.inbox.triage([original], { action: 'done' }, OWNER);
    expect(ids(fx)).toEqual([]);
    fx.advance();
    const again = fx.capture.capture({ idempotencyKey: nextKey(), channel: 'bookmarklet', url: 'https://again.example.net/x?utm_source=q' }, caller);
    expect(again.result).toMatchObject({ itemId: original, outcome: 'seen-again' });
    expect(ids(fx, { tab: 'duplicates' })).toEqual([original]);
    expect(ids(fx, { tab: 'needs-review' })).toEqual([]);
    const entry = fx.inbox.list().entries[0]!;
    expect(entry).toMatchObject({ channel: 'quick', seenAgainCount: 1, lastSeenAt: stamp(fx), item: { inboxReason: 'duplicate' } });
    expect(fx.inbox.count()).toMatchObject({ total: 1, duplicates: 1, needsReview: 0 });
  });

  it('hides a snoozed item until its time passes, with no job, and the filters show or isolate it', () => {
    const fx = start();
    const a = note(fx, 'a');
    const b = note(fx, 'b');
    const until = stamp(fx, 3_600_000);
    fx.inbox.triage([a], { action: 'snooze', until }, OWNER);
    expect(ids(fx)).toEqual([b]);
    expect(ids(fx, { snoozed: 'show' })).toEqual([b, a]);
    expect(ids(fx, { snoozed: 'only' })).toEqual([a]);
    expect(fx.inbox.count()).toEqual({ total: 1, needsReview: 0, duplicates: 0, snoozed: 1, nextWakeAt: until });
    fx.advance(3_599_000);
    expect(ids(fx)).toEqual([b]);
    fx.advance(1000); // the instant itself: no longer hidden
    expect(ids(fx)).toEqual([b, a]);
    expect(ids(fx, { snoozed: 'only' })).toEqual([]);
    expect(fx.inbox.count()).toEqual({ total: 2, needsReview: 0, duplicates: 0, snoozed: 0, nextWakeAt: null });
    expect(row(fx, a).snoozed_until).toBe(until); // nothing cleared it: the list applied it
  });
});

describe('needs-review is folded into the inbox (PD-159, PD-183)', () => {
  it('puts a conflict copy and a deleted-edit item in the inbox with reason needs-review, the trashed one included', () => {
    const fx = start();
    const base = names('t', 30);
    const item = fx.items.create({ type: 'note', title: 'Shared', tags: base }, OWNER);
    fx.advance();
    fx.items.update(item.id, { basedOnRevision: 1, patch: { tags: [...base, ...names('a', 15)] } }, DEVICE_A);
    fx.advance();
    const conflict = fx.items.update(item.id, {
      basedOnRevision: 1, patch: { tags: [...base, ...names('b', 15)] }, at: stamp(fx),
      base: { type: 'note', title: 'Shared', pinned: false, archived: false, needsReview: false, trashedAt: null, collectionIds: [], tags: [...base].sort() },
    }, DEVICE_B);
    expect(conflict.status).toBe('conflict-copied');
    const copyId = conflict.conflictCopyId!;
    expect(row(fx, copyId)).toMatchObject({ inbox_reason: 'needs-review', needs_review: 1, inbox_at: stamp(fx) });

    // Edited after it was deleted elsewhere: it stays in the trash, flagged, and waits in the inbox.
    const doomed = fx.items.create({ type: 'note', title: 'Doomed' }, OWNER);
    fx.advance();
    fx.items.trash(doomed.id, OWNER);
    fx.advance();
    const edited = fx.items.update(doomed.id, { basedOnRevision: fx.items.get(doomed.id)!.revision, patch: { title: 'Doomed, revised' } }, DEVICE_A);
    expect(edited.item).toMatchObject({ trashedAt: expect.any(String), deletedEdit: true, needsReview: true, inboxReason: 'needs-review', inboxAt: stamp(fx) });

    expect(new Set(ids(fx, { tab: 'needs-review' }))).toEqual(new Set([copyId, doomed.id]));
    expect(fx.inbox.count()).toMatchObject({ total: 2, needsReview: 2 });
    // A plain trashed item is not in the inbox, and the original that was merged is not either.
    expect(ids(fx)).not.toContain(item.id);
  });

  it('reaches a trashed item through a document edit and through a tag, a collection and an archive too', () => {
    const fx = start();
    const a = fx.items.create({ type: 'note', title: 'A' }, OWNER).id;
    const b = fx.items.create({ type: 'note', title: 'B' }, OWNER).id;
    fx.items.trash(a, OWNER);
    fx.items.trash(b, OWNER);
    fx.advance();
    fx.items.touchContent(a, DEVICE_A);
    fx.tags.addToItem(b, 'late', DEVICE_B);
    expect(row(fx, a)).toMatchObject({ inbox_reason: 'needs-review', deleted_edit: 1 });
    expect(row(fx, b)).toMatchObject({ inbox_reason: 'needs-review', deleted_edit: 1, trashed_at: expect.any(String) });
    expect(new Set(ids(fx))).toEqual(new Set([a, b]));
  });
});

describe('the existing mutation paths clear the inbox', () => {
  it('a tag, a collection, an archive and the trash take an item out, in the same revision, with the item fed', () => {
    const fx = start();
    const collection = fx.collections.create({ name: 'Reading' }, OWNER).id;
    const [t, c, ar, tr] = [note(fx, 'to tag'), note(fx, 'to file'), note(fx, 'to archive'), note(fx, 'to trash')];

    const before = readFeed(fx.db, 0, 1000).nextSeq;
    fx.advance();
    fx.tags.addToItem(t, 'inbox-hook', OWNER);
    expect(row(fx, t)).toMatchObject({ inbox_at: null, inbox_reason: null, snoozed_until: null, revision: 2 });
    expect(feedKinds(fx, before)).toEqual(expect.arrayContaining(['item-tag:upsert', 'tag:upsert', 'item:upsert']));

    fx.collections.addItem(collection, c, OWNER);
    expect(row(fx, c)).toMatchObject({ inbox_at: null, revision: 2 });
    fx.items.setArchived(ar, true, OWNER);
    expect(row(fx, ar)).toMatchObject({ inbox_at: null, archived: 1 });
    fx.items.trash(tr, OWNER);
    expect(row(fx, tr)).toMatchObject({ inbox_at: null, inbox_reason: null });
    expect(ids(fx)).toEqual([]);
  });

  it('leaves it alone for the edits that are not triage: removing a tag, un-archiving, a title, a pin, and a stale edit of an item that re-entered', () => {
    const fx = start();
    const id = note(fx, 'stays');
    fx.items.update(id, { basedOnRevision: 1, patch: { title: 'Renamed', pinned: true } }, OWNER);
    expect(row(fx, id).inbox_at).not.toBeNull();
    fx.tags.removeFromItem(id, 'absent', OWNER);
    fx.items.setArchived(id, false, OWNER);
    expect(row(fx, id).inbox_at).not.toBeNull();

    // An archive made BEFORE the item came back (a replica's late operation) does not triage it: the newer entry wins.
    const stale = stamp(fx, -60_000);
    fx.advance();
    fx.items.update(id, { basedOnRevision: fx.items.get(id)!.revision, patch: { archived: true }, at: stale }, DEVICE_A);
    expect(row(fx, id)).toMatchObject({ archived: 1 });
    expect(row(fx, id).inbox_at).not.toBeNull();
  });
});

describe('item.update carries the inbox fields (the replica path)', () => {
  it('leaves, re-enters, snoozes and unsnoozes as last-writer-wins, and validates its shape', () => {
    const fx = start();
    const id = note(fx, 'offline triage');
    const entered = row(fx, id).inbox_at!;
    const rev = (): number => fx.items.get(id)!.revision;
    fx.advance();

    // Snooze alone.
    const until = stamp(fx, 7_200_000);
    expect(fx.items.update(id, { basedOnRevision: rev(), patch: { snoozedUntil: until }, at: stamp(fx) }, DEVICE_A).item).toMatchObject({ inboxAt: entered, snoozedUntil: until });
    expect(fx.items.update(id, { basedOnRevision: rev(), patch: { snoozedUntil: null }, at: stamp(fx) }, DEVICE_A).item.snoozedUntil).toBeNull();

    // Done: leave. A snooze patch after that is a no-op (nothing to snooze).
    expect(fx.items.update(id, { basedOnRevision: rev(), patch: { inboxAt: null }, at: stamp(fx) }, DEVICE_A).item).toMatchObject({ inboxAt: null, inboxReason: null, snoozedUntil: null });
    expect(fx.items.update(id, { basedOnRevision: rev(), patch: { snoozedUntil: until }, at: stamp(fx) }, DEVICE_A).status).toBe('unchanged');

    // Return to the inbox; an older return does not replace a newer entry.
    fx.advance();
    const back = stamp(fx);
    expect(fx.items.update(id, { basedOnRevision: rev(), patch: { inboxAt: back, inboxReason: 'capture' }, at: back }, DEVICE_B).item).toMatchObject({ inboxAt: back, inboxReason: 'capture' });
    const older = stamp(fx, -30_000);
    expect(fx.items.update(id, { basedOnRevision: rev(), patch: { inboxAt: older, inboxReason: 'needs-review' }, at: older }, DEVICE_B).status).toBe('unchanged');
    // A leave made before the item re-entered does not take it out again.
    expect(fx.items.update(id, { basedOnRevision: rev(), patch: { inboxAt: null }, at: stamp(fx, -10_000) }, DEVICE_B).item.inboxAt).toBe(back);

    const bad = (patch: Record<string, unknown>): string => refusal(() => fx.items.update(id, { basedOnRevision: rev(), patch }, OWNER)).code;
    expect(bad({ inboxAt: back })).toBe('invalid'); // no reason
    expect(bad({ inboxReason: 'capture' })).toBe('invalid'); // reason without inboxAt
    expect(bad({ inboxAt: null, snoozedUntil: until })).toBe('invalid'); // leaving carries nothing
    expect(bad({ inboxAt: 'soon', inboxReason: 'capture' })).toBe('invalid');
    expect(bad({ snoozedUntil: 'later' })).toBe('invalid');
    expect(bad({ inboxAt: back, inboxReason: 'because' })).toBe('invalid');
  });
});

describe('triage', () => {
  it('files, tags, archives, trashes and finishes: each leaves the inbox, resolves the review flag and writes feed rows with the item', () => {
    const fx = start();
    const notebook = fx.collections.create({ name: 'Reading' }, OWNER).id;
    const [f, t, ar, tr, d] = [note(fx, 'file me'), note(fx, 'tag me'), note(fx, 'archive me'), note(fx, 'trash me'), note(fx, 'done')];
    fx.db.prepare('UPDATE items SET needs_review = 1 WHERE id = ?').run(t); // a flagged item: triage resolves it
    const start0 = readFeed(fx.db, 0, 1000).nextSeq;

    expect(fx.inbox.triage([f], { action: 'file', collectionId: notebook }, OWNER)).toMatchObject({ action: 'file', applied: 1, results: [{ itemId: f, status: 'applied' }] });
    expect(fx.items.get(f)).toMatchObject({ collectionIds: [notebook], inboxAt: null });
    expect(fx.inbox.triage([t], { action: 'tag', tags: ['Read Later', '#research'] }, OWNER).applied).toBe(1);
    expect(fx.items.get(t)).toMatchObject({ tags: ['read later', 'research'], inboxAt: null, needsReview: false });
    expect(fx.inbox.triage([ar], { action: 'archive' }, OWNER).applied).toBe(1);
    expect(fx.items.get(ar)).toMatchObject({ archived: true, inboxAt: null });
    expect(fx.inbox.triage([tr], { action: 'trash' }, OWNER).applied).toBe(1);
    expect(fx.items.get(tr)).toMatchObject({ trashedAt: expect.any(String), inboxAt: null });
    expect(fx.inbox.triage([d], { action: 'done' }, OWNER).applied).toBe(1);
    expect(fx.items.get(d)).toMatchObject({ inboxAt: null, trashedAt: null });
    expect(ids(fx)).toEqual([]);
    expect(feedKinds(fx, start0)).toEqual(expect.arrayContaining(['member:upsert', 'item-tag:upsert', 'tag:upsert', 'item:upsert']));

    // Doing it again changes nothing and says so.
    expect(fx.inbox.triage([d], { action: 'done' }, OWNER)).toMatchObject({ applied: 0, unchanged: 1 });
    expect(fx.inbox.triage([f], { action: 'file', collectionId: notebook }, OWNER)).toMatchObject({ applied: 0, unchanged: 1 });
    expect(fx.inbox.triage([ar], { action: 'archive' }, OWNER).unchanged).toBe(1);
    expect(fx.inbox.triage([tr], { action: 'trash' }, OWNER).unchanged).toBe(1);
  });

  it('applies one transaction per item: a bulk call goes on past an item that fails and reports each', () => {
    const fx = start();
    const notebook = fx.collections.create({ name: 'Inbox sort' }, OWNER).id;
    const good = [note(fx, 'one'), note(fx, 'two'), note(fx, 'three')];
    const plainTrash = fx.items.create({ type: 'note', title: 'in the trash' }, OWNER).id;
    fx.items.trash(plainTrash, OWNER);
    const unknown = '0192f0f4-7b7a-7a3e-8e1a-000000000999';

    const outcome = fx.inbox.triage([good[0]!, unknown, plainTrash, good[1]!, good[2]!, good[0]!], { action: 'file', collectionId: notebook }, OWNER);
    expect(outcome).toMatchObject({ action: 'file', applied: 3, unchanged: 0, failed: 2 });
    expect(outcome.results.map((r) => [r.itemId, r.status, r.reason])).toEqual([
      [good[0], 'applied', undefined], [unknown, 'failed', 'not-found'], [plainTrash, 'failed', 'invalid'], [good[1], 'applied', undefined], [good[2], 'applied', undefined],
    ]);
    expect(ids(fx)).toEqual([]);
    expect(fx.collections.listItems(notebook).items.map((i) => i.id).sort()).toEqual([...good].sort());
  });

  it('is atomic per item: a failure after a first step leaves that item exactly as it was', () => {
    const fx = start();
    const full = fx.collections.create({ name: 'Target' }, OWNER).id;
    const doomed = fx.items.create({ type: 'note', title: 'Doomed' }, OWNER).id;
    fx.items.trash(doomed, OWNER);
    fx.advance();
    fx.items.touchContent(doomed, DEVICE_A); // trashed, deleted-edit, in the inbox
    // 50 collections already: the restore that precedes filing would succeed, then adding the 51st is refused.
    const insert = fx.db.prepare('INSERT INTO collections(id, name, sort, revision, created_at, updated_at) VALUES(?, ?, 0, 1, ?, ?)');
    const member = fx.db.prepare('INSERT INTO collection_members(item_id, collection_id, added_at) VALUES(?, ?, ?)');
    for (let i = 0; i < 50; i += 1) { insert.run(`c${i}`, `C${i}`, stamp(fx), stamp(fx)); member.run(doomed, `c${i}`, stamp(fx)); }
    const before = { row: row(fx, doomed), feed: readFeed(fx.db, 0, 1000).nextSeq, audit: fx.outbox().length };

    const outcome = fx.inbox.triage([doomed], { action: 'file', collectionId: full }, OWNER);
    expect(outcome.results).toMatchObject([{ itemId: doomed, status: 'failed', reason: 'limit-exceeded' }]);
    expect(row(fx, doomed)).toEqual(before.row); // still trashed, still deleted-edit, still in the inbox
    expect(readFeed(fx.db, 0, 1000).nextSeq).toBe(before.feed);
    expect(fx.outbox().filter((e) => e.event === 'savesphere.item-restored')).toHaveLength(0);
    expect(fx.outbox()).toHaveLength(before.audit + 1); // only the triage summary
  });

  it('keeps a deleted-edit item when it is filed or tagged (it is restored), and leaves it in the trash for done or trash', () => {
    const fx = start();
    const notebook = fx.collections.create({ name: 'Kept' }, OWNER).id;
    const make = (title: string): string => {
      const id = fx.items.create({ type: 'note', title }, OWNER).id;
      fx.items.trash(id, OWNER);
      fx.advance();
      fx.items.touchContent(id, DEVICE_A);
      return id;
    };
    const filed = make('filed');
    const tagged = make('tagged');
    const kept = make('stay deleted');
    const trashed = make('trash again');
    expect(fx.inbox.count().needsReview).toBe(4);

    fx.inbox.triage([filed], { action: 'file', collectionId: notebook }, OWNER);
    fx.inbox.triage([tagged], { action: 'tag', tags: ['kept'] }, OWNER);
    fx.inbox.triage([kept], { action: 'done' }, OWNER);
    fx.inbox.triage([trashed], { action: 'trash' }, OWNER);
    expect(fx.items.get(filed)).toMatchObject({ trashedAt: null, deletedEdit: false, needsReview: false, inboxAt: null, collectionIds: [notebook] });
    expect(fx.items.get(tagged)).toMatchObject({ trashedAt: null, needsReview: false, inboxAt: null, tags: ['kept'] });
    expect(fx.items.get(kept)).toMatchObject({ trashedAt: expect.any(String), deletedEdit: false, needsReview: false, inboxAt: null });
    expect(fx.items.get(trashed)).toMatchObject({ trashedAt: expect.any(String), deletedEdit: false, needsReview: false, inboxAt: null });
    expect(fx.inbox.count().total).toBe(0);
  });

  it('snoozes, unsnoozes and returns, and an item that is not in the inbox is unchanged', () => {
    const fx = start();
    const id = note(fx, 'later');
    const until = stamp(fx, 86_400_000);
    const rev = fx.items.get(id)!.revision;
    expect(fx.inbox.triage([id], { action: 'snooze', until }, OWNER).applied).toBe(1);
    expect(fx.items.get(id)).toMatchObject({ snoozedUntil: until, revision: rev + 1, updatedAt: row(fx, id).updated_at });
    expect(fx.inbox.triage([id], { action: 'snooze', until }, OWNER).unchanged).toBe(1);
    expect(fx.inbox.triage([id], { action: 'unsnooze' }, OWNER).applied).toBe(1);
    expect(fx.items.get(id)!.snoozedUntil).toBeNull();

    fx.inbox.triage([id], { action: 'snooze', until }, OWNER);
    expect(fx.inbox.triage([id], { action: 'return' }, OWNER).applied).toBe(1); // ends the snooze, not a re-entry
    expect(fx.items.get(id)).toMatchObject({ snoozedUntil: null, inboxReason: 'capture' });
    expect(fx.inbox.triage([id], { action: 'return' }, OWNER).unchanged).toBe(1);

    fx.inbox.triage([id], { action: 'done' }, OWNER);
    expect(fx.inbox.triage([id], { action: 'snooze', until }, OWNER).unchanged).toBe(1);
    expect(fx.inbox.triage([id], { action: 'unsnooze' }, OWNER).unchanged).toBe(1);
    fx.advance();
    expect(fx.inbox.triage([id], { action: 'return' }, OWNER).applied).toBe(1);
    expect(fx.items.get(id)).toMatchObject({ inboxAt: stamp(fx), inboxReason: 'capture', snoozedUntil: null });
    fx.items.trash(id, OWNER);
    expect(fx.inbox.triage([id], { action: 'return' }, OWNER).results[0]).toMatchObject({ status: 'failed', reason: 'invalid' });
  });

  it('refuses a request that is wrong as a whole before touching any item, and writes no audit row', () => {
    const fx = start();
    const id = note(fx, 'x');
    const trashedCollection = fx.collections.create({ name: 'Old' }, OWNER).id;
    fx.collections.trash(trashedCollection, OWNER);
    const audits = fx.outbox().length;
    const code = (run: () => unknown): string => refusal(run).code;
    const t = (input: Parameters<CaptureFixture['inbox']['triage']>[1], list: string[] = [id]): string => code(() => fx.inbox.triage(list, input, OWNER));

    expect(t({ action: 'file' })).toBe('invalid');
    expect(t({ action: 'file', collectionId: 'nope' })).toBe('not-found');
    expect(t({ action: 'file', collectionId: trashedCollection })).toBe('invalid');
    expect(t({ action: 'tag' })).toBe('invalid');
    expect(t({ action: 'tag', tags: [] })).toBe('invalid');
    expect(t({ action: 'tag', tags: ['a,b'] })).toBe('invalid');
    expect(t({ action: 'tag', tags: names('t', 21) })).toBe('invalid');
    expect(t({ action: 'snooze' })).toBe('invalid');
    expect(t({ action: 'snooze', until: stamp(fx, -1000) })).toBe('invalid');
    expect(t({ action: 'snooze', until: stamp(fx, 367 * 86_400_000) })).toBe('invalid');
    expect(t({ action: 'snooze', until: 'tomorrow' })).toBe('invalid');
    expect(t({ action: 'explode' as never })).toBe('invalid');
    expect(t({ action: 'done' }, [])).toBe('invalid');
    expect(t({ action: 'done' }, Array.from({ length: INBOX_BULK_MAX + 1 }, (_, i) => `i${i}`))).toBe('invalid');
    expect(fx.items.get(id)!.inboxAt).not.toBeNull();
    expect(fx.outbox()).toHaveLength(audits);
  });

  it('writes one inbox-triaged audit row per call with the action and counts only', () => {
    const fx = start();
    const [a, b] = [note(fx, 'secret title one'), note(fx, 'secret title two')];
    fx.inbox.triage([a, b, 'missing-item'], { action: 'tag', tags: ['private-tag'] }, OWNER);
    const events = fx.outbox().filter((e) => e.event === 'savesphere.inbox-triaged');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actor_kind: 'owner', actor_id: 'owner-1' });
    expect(JSON.parse(events[0]!.payload_json)).toEqual({ action: 'tag', requested: 3, applied: 2, unchanged: 0, failed: 1 });
    expect(events[0]!.payload_json).not.toContain('secret');
    expect(events[0]!.payload_json).not.toContain('private-tag');
    expect(events[0]!.payload_json).not.toContain(a);
  });
});

describe('the bookmark rows reach the change feed (Milestone 898)', () => {
  it('writes a bookmark feed row when the bookmark is created and whenever a job changes its row', async () => {
    const fx = start();
    const before = readFeed(fx.db, 0, 1000).nextSeq;
    const id = bookmark(fx, 'https://feed.example.org/page');
    const created = readFeed(fx.db, before, 1000).entries.filter((e) => e.entityKind === 'bookmark');
    expect(created).toMatchObject([{ entityId: id, op: 'upsert', revision: 1, deviceId: null }]);
    expect(feedKinds(fx, before).indexOf('item:upsert')).toBeLessThan(feedKinds(fx, before).indexOf('bookmark:upsert'));
    // The "seen again" bump moves the item's revision; the next bookmark row carries it.
    const seq = readFeed(fx.db, 0, 1000).nextSeq;
    fx.advance();
    fx.capture.capture({ idempotencyKey: nextKey(), channel: 'quick', url: 'https://feed.example.org/page#frag' }, caller);
    expect(readFeed(fx.db, seq, 1000).entries.map((e) => e.entityKind)).toContain('item');
    // No tombstone for a bookmark row.
    expect(fx.count('tombstones', "entity_kind = 'bookmark'")).toBe(0);
  });
});
