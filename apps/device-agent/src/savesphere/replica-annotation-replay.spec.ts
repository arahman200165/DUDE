import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HubApiError } from '@dude-devtools/api-client';
import { pdfAnnotationsDocId } from '@dude-devtools/savesphere';
import { allRows } from '@dude-devtools/sqlite-store';
import { createMemoryBlobStore } from './blob-store.js';
import { DOC_PUSH_BATCH_BYTES, DOC_STATE_CEILING_BYTES, DOC_UPDATE_CEILING_BYTES } from './ceilings.js';
import { FakeHub, T0, bytesOf, feedEntry, hubAttachment, hubItem, makeReplica, sha256Of } from './replica-fixtures.js';
import { openReplicaDatabase } from './replica-db.js';
import { createSaveSphereReplica } from './replica.js';
import type { SaveSphereReplica } from './replica.js';
import { createReplicaSyncDriver } from './replica-sync.js';

/**
 * The replica leg of the offline annotation merge suite (32-SS4, Milestone 982): `pdf-annotations` layers on the desktop replica. The replica treats an update as opaque bytes, so every case here
 * is about WHICH document an update belongs to, in WHAT order it reaches the Hub, and what survives a crash, a refusal or a purge. The real Yjs model lives in `packages/savesphere-pdf`
 * (the Agent may not import it); `tests/savesphere-*.spec.ts` own anything that needs real Yjs.
 */

const closers: Array<() => void> = [];
const dirs: string[] = [];
afterEach(() => {
  while (closers.length > 0) closers.pop()?.();
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

const PDF_BYTES = bytesOf(1, 2, 3);
const SHA_A = sha256Of(PDF_BYTES);
const SHA_B = sha256Of(bytesOf(9, 9, 9));
const LAYER_A = pdfAnnotationsDocId('att1', SHA_A);
const hex = (b: Uint8Array | null): string => (b === null ? 'null' : Buffer.from(b).toString('hex'));
const page = (entries: ReturnType<typeof feedEntry>[]) => ({ entries, nextSeq: entries[entries.length - 1]?.seq ?? 0, headSeq: entries[entries.length - 1]?.seq ?? 0 });
const pdfAttachment = (id: string, itemId: string, bytes = PDF_BYTES) => hubAttachment(id, itemId, bytes, { mediaType: 'application/pdf', role: 'original' });

/** A Hub that numbers an update once however often it is pushed (the real Hub dedupes by update content) and can refuse chosen updates for good. */
class ScriptedHub extends FakeHub {
  readonly seenUpdates = new Set<string>();
  /** Every push as it reached the wire: the docId and the decoded updates, in order. */
  readonly wire: Array<{ itemId: string; docId: string | undefined; updates: string[] }> = [];
  refuse: (bytes: Uint8Array) => boolean = () => false;
  override async pushDocUpdates(itemId: string, updates: readonly string[], docId?: string): ReturnType<FakeHub['pushDocUpdates']> {
    this.wire.push({ itemId, docId, updates: updates.map((u) => Buffer.from(u, 'base64').toString('hex')) });
    if (updates.some((u) => this.refuse(new Uint8Array(Buffer.from(u, 'base64'))))) throw new HubApiError(413, 'payload-too-large', 'Too large.', 'update-too-large');
    const key = docId ?? itemId;
    const fresh = updates.filter((u) => !this.seenUpdates.has(`${key}|${u}`));
    const lastBefore = this.docs.get(key)?.lastSeq ?? 0;
    // A replay: the Hub numbers only what it has not seen and answers `duplicate` for the rest. An update counts as seen only once the push succeeded.
    const numbered = fresh.length === 0 ? null : await super.pushDocUpdates(itemId, fresh, docId);
    for (const u of fresh) this.seenUpdates.add(`${key}|${u}`);
    if (numbered !== null && fresh.length === updates.length) return numbered;
    const lastSeq = this.docs.get(key)?.lastSeq ?? lastBefore;
    return { results: updates.map((u) => ({ seq: lastSeq, duplicate: !fresh.includes(u) })), lastSeq };
  }
}

interface Rig { replica: SaveSphereReplica; hub: ScriptedHub; driver: ReturnType<typeof createReplicaSyncDriver> }
function rig(options: { feedPageSize?: number } = {}): Rig {
  const { replica, close } = makeReplica();
  closers.push(close);
  replica.markEnabled(); replica.markConfirmed();
  const hub = new ScriptedHub();
  const driver = createReplicaSyncDriver({ replica, hub, now: () => new Date(T0), ...(options.feedPageSize === undefined ? {} : { limits: { feedPageSize: options.feedPageSize } }) });
  return { replica, hub, driver };
}
/** A file item `f1` with a PDF attachment `att1` on the Hub, already synced into the replica. */
async function synced(extra: (hub: ScriptedHub) => void = () => undefined): Promise<Rig> {
  const r = rig();
  r.hub.addItem(hubItem('f1', { type: 'file' }));
  r.hub.addAttachment(pdfAttachment('att1', 'f1'), PDF_BYTES);
  extra(r.hub);
  expect(await r.driver.syncOnce()).toMatchObject({ outcome: 'ok', error: null });
  return r;
}
const pendingRows = (replica: SaveSphereReplica) =>
  allRows<{ doc_id: string; item_id: string | null; local_id: number; state: string }>(replica.db.prepare('SELECT doc_id, item_id, local_id, state FROM doc_pending ORDER BY doc_id, local_id'));
const docRows = (replica: SaveSphereReplica) =>
  allRows<{ doc_id: string; item_id: string | null; kind: string; remote_seq: number; last_seq: number }>(replica.db.prepare('SELECT doc_id, item_id, kind, remote_seq, last_seq FROM docs ORDER BY doc_id'));

describe('an annotation layer announced before its attachment', () => {
  it('stays ownerless, refuses local updates, and resolves and flushes when the attachment arrives in a later feed page', async () => {
    const { replica, hub, driver } = rig({ feedPageSize: 1 });
    hub.addItem(hubItem('f1', { type: 'file' }));
    // The layer's document row reaches the feed before the attachment row (seq 2, then 3).
    hub.acceptDocUpdates('f1', [bytesOf(7), bytesOf(8)], LAYER_A);
    hub.addAttachment(pdfAttachment('att1', 'f1'), PDF_BYTES);
    expect(hub.feed.map((e) => e.entityKind)).toEqual(['item', 'doc', 'attachment']);

    // Page by page: after the doc page the layer is ownerless and nothing can be written to it.
    const first = await hub.readFeed({ afterSeq: 0, limit: 2 });
    replica.applyFeedPage(first, { items: [hubItem('f1', { type: 'file' })] });
    expect(docRows(replica)).toEqual([{ doc_id: LAYER_A, item_id: null, kind: 'pdf-annotations', remote_seq: 2, last_seq: 0 }]);
    expect(() => replica.appendLocalUpdate(LAYER_A, bytesOf(1))).toThrow(expect.objectContaining({ code: 'unknown-item' }));
    expect(pendingRows(replica)).toEqual([]);
    expect(replica.planDocPulls().pull).toEqual([]);

    // The attachment arrives in a later page: the next plan gives the layer its item, and a full run pulls its numbered updates.
    const second = await hub.readFeed({ afterSeq: first.nextSeq, limit: 2 });
    replica.applyFeedPage(second, { attachments: [pdfAttachment('att1', 'f1')] });
    expect(await driver.syncOnce()).toMatchObject({ outcome: 'ok', docs: { pulled: 2, skipped: 0 } });
    expect(docRows(replica)).toEqual([{ doc_id: LAYER_A, item_id: 'f1', kind: 'pdf-annotations', remote_seq: 2, last_seq: 2 }]);
    expect(replica.materializeDoc(LAYER_A)?.updates.map((u) => hex(u.bytes))).toEqual(['07', '08']);

    // Now a local edit goes to the right item and document, with the docId on the wire.
    replica.appendLocalUpdate(LAYER_A, bytesOf(9));
    await driver.syncOnce();
    expect(hub.wire).toEqual([{ itemId: 'f1', docId: LAYER_A, updates: ['09'] }]);
    expect(hub.docs.get(LAYER_A)?.entries.map((e) => hex(e.bytes))).toEqual(['07', '08', '09']);
  });

  it('resolves inside one driver run when the whole feed is one page, and pushes the edits made after the resolve', async () => {
    const { replica, hub, driver } = rig();
    hub.addItem(hubItem('f1', { type: 'file' }));
    hub.acceptDocUpdates('f1', [bytesOf(7)], LAYER_A);
    hub.addAttachment(pdfAttachment('att1', 'f1'), PDF_BYTES);
    await driver.syncOnce();
    expect(docRows(replica)[0]).toMatchObject({ doc_id: LAYER_A, item_id: 'f1' });
    replica.appendLocalUpdate(LAYER_A, bytesOf(1));
    replica.appendLocalUpdate(LAYER_A, bytesOf(2));
    await driver.syncOnce();
    expect(hub.wire.map((w) => [w.itemId, w.docId, w.updates])).toEqual([['f1', LAYER_A, ['01', '02']]]);
  });

  it('removes an ownerless layer with the item once its attachment has arrived, and its pending rows never reach the Hub', async () => {
    const { replica, hub, driver } = rig();
    replica.applyFeedPage(page([feedEntry(1, 'item', 'f1'), feedEntry(2, 'doc', LAYER_A, 'upsert', 3)]), { items: [hubItem('f1', { type: 'file' })] });
    expect(docRows(replica)).toEqual([expect.objectContaining({ item_id: null })]);
    replica.applyFeedPage(page([feedEntry(3, 'attachment', 'att1')]), { attachments: [pdfAttachment('att1', 'f1')] });
    // The layer is still ownerless (nothing planned yet): the item purge must take it along.
    replica.applyFeedPage(page([feedEntry(4, 'item', 'f1', 'delete')]), {});
    for (const table of ['docs', 'doc_updates', 'doc_pending', 'attachments']) expect(allRows(replica.db.prepare(`SELECT 1 FROM ${table}`))).toEqual([]);
    expect(await driver.syncOnce()).toMatchObject({ outcome: 'ok' });
    expect(hub.wire).toEqual([]);
  });

  it('does not keep an ownerless layer row whose attachment (or whole item) vanishes in the same feed page', async () => {
    const { replica } = await synced();
    const later = pdfAnnotationsDocId('att1', SHA_B);
    // The layer's row and the item purge travel in one page: the purge removed the attachment, so the row could never get an owner.
    replica.applyFeedPage(page([feedEntry(60, 'doc', later, 'upsert', 2), feedEntry(61, 'item', 'f1', 'delete')]), {});
    expect(docRows(replica)).toEqual([]);
    // The same for an attachment tombstone beside a surviving item.
    replica.applyFeedPage(page([feedEntry(62, 'item', 'f2'), feedEntry(63, 'attachment', 'att2'), feedEntry(64, 'doc', pdfAnnotationsDocId('att2', SHA_A), 'upsert', 2)]), { items: [hubItem('f2', { type: 'file' })], attachments: [pdfAttachment('att2', 'f2')] });
    expect(docRows(replica).map((d) => d.item_id)).toEqual(['f2']);
    replica.applyFeedPage(page([feedEntry(65, 'attachment', 'att2', 'delete'), feedEntry(66, 'doc', pdfAnnotationsDocId('att2', SHA_B), 'upsert', 1)]), {});
    expect(docRows(replica).map((d) => d.doc_id)).toEqual([pdfAnnotationsDocId('att2', SHA_A)]);
  });

  it('drops pending layer updates with the item when it is purged after they were written', async () => {
    const { replica, hub, driver } = await synced();
    replica.appendLocalUpdate(LAYER_A, bytesOf(1));
    replica.appendLocalUpdate(LAYER_A, bytesOf(2));
    expect(replica.docsWithPending().map((d) => d.docId)).toEqual([LAYER_A]);
    replica.applyFeedPage(page([feedEntry(hub.headSeq() + 1, 'item', 'f1', 'delete')]), {});
    expect(replica.docsWithPending()).toEqual([]);
    for (const table of ['docs', 'doc_updates', 'doc_pending']) expect(allRows(replica.db.prepare(`SELECT 1 FROM ${table}`))).toEqual([]);
    hub.wire.length = 0;
    await driver.syncOnce();
    expect(hub.wire).toEqual([]);
  });

  it('keeps the layer of a tombstoned attachment under its item until the item is purged (a layer outlives its attachment row)', async () => {
    const { replica } = await synced();
    replica.appendLocalUpdate(LAYER_A, bytesOf(1));
    replica.applyFeedPage(page([feedEntry(50, 'attachment', 'att1', 'delete')]), {});
    expect(replica.materializeDoc(LAYER_A)).toMatchObject({ itemId: 'f1', pending: [expect.objectContaining({})] });
    replica.applyFeedPage(page([feedEntry(51, 'item', 'f1', 'delete')]), {});
    expect(docRows(replica)).toEqual([]);
  });
});

describe('offline edits to a layer replay in order, keyed by document', () => {
  it('queues pending updates per doc_id (not per item), numbers them per document and keeps the order across two layers of one item', async () => {
    const { replica, hub, driver } = await synced((h) => h.addAttachment(pdfAttachment('att2', 'f1', bytesOf(4, 5)), bytesOf(4, 5)));
    const layerB = pdfAnnotationsDocId('att2', sha256Of(bytesOf(4, 5)));
    replica.appendLocalUpdate(LAYER_A, bytesOf(1));
    replica.appendLocalUpdate(layerB, bytesOf(21));
    replica.appendLocalUpdate(LAYER_A, bytesOf(2));
    replica.appendLocalUpdate(layerB, bytesOf(22));
    replica.appendLocalUpdate(LAYER_A, bytesOf(3));
    expect(pendingRows(replica)).toEqual([
      { doc_id: LAYER_A, item_id: 'f1', local_id: 1, state: 'pending' },
      { doc_id: LAYER_A, item_id: 'f1', local_id: 2, state: 'pending' },
      { doc_id: LAYER_A, item_id: 'f1', local_id: 3, state: 'pending' },
      { doc_id: layerB, item_id: 'f1', local_id: 1, state: 'pending' },
      { doc_id: layerB, item_id: 'f1', local_id: 2, state: 'pending' },
    ]);
    expect(replica.materializeDoc(LAYER_A)?.pending.map((p) => hex(p.bytes))).toEqual(['01', '02', '03']);
    expect(replica.materializeDoc(layerB)?.pending.map((p) => hex(p.bytes))).toEqual(['15', '16']);
    expect(replica.docsWithPending().map((d) => d.docId).sort()).toEqual([LAYER_A, layerB].sort());
    // One item, two documents: itemsWithPendingDocs names the item once.
    expect(replica.itemsWithPendingDocs()).toEqual(['f1']);

    hub.wire.length = 0;
    expect(await driver.syncOnce()).toMatchObject({ outcome: 'ok', docs: { pushed: 5, pushFailed: 0 } });
    // Each document is pushed as its own call, in the order the edits were made, with the docId and the owning item on the wire.
    expect(hub.wire.map((w) => [w.itemId, w.docId, w.updates]).sort((a, b) => String(a[1]).localeCompare(String(b[1])))).toEqual(
      [['f1', LAYER_A, ['01', '02', '03']], ['f1', layerB, ['15', '16']]].sort((a, b) => String(a[1]).localeCompare(String(b[1]))),
    );
    expect(hub.docs.get(LAYER_A)?.entries.map((e) => hex(e.bytes))).toEqual(['01', '02', '03']);
    expect(hub.docs.get(layerB)?.entries.map((e) => hex(e.bytes))).toEqual(['15', '16']);
    // The ack removed every pending row, and the numbered copies came back through the pull.
    expect(pendingRows(replica)).toEqual([]);
    expect(replica.outbox().docUpdates).toEqual({ pending: 0, inflight: 0, failed: 0 });
    expect(replica.materializeDoc(LAYER_A)).toMatchObject({ lastSeq: 3, pending: [] });
  });

  it('is idempotent per op id: a renderer retry of the same update stores one row', async () => {
    const { replica } = await synced();
    const first = replica.appendLocalUpdate(LAYER_A, bytesOf(1), { opId: 'op-1' });
    const again = replica.appendLocalUpdate(LAYER_A, bytesOf(1), { opId: 'op-1' });
    expect(first).toMatchObject({ opId: 'op-1', localId: 1, duplicate: false });
    expect(again).toMatchObject({ opId: 'op-1', localId: 1, duplicate: true });
    expect(pendingRows(replica)).toHaveLength(1);
  });

  it('claims at most one 512 KiB batch of a layer, in order, and always at least one update', async () => {
    const { replica } = await synced();
    const big = (n: number): Uint8Array => new Uint8Array(DOC_UPDATE_CEILING_BYTES).fill(n);
    for (const n of [1, 2, 3]) replica.appendLocalUpdate(LAYER_A, big(n), { opId: `big-${n}` });
    expect(DOC_PUSH_BATCH_BYTES).toBe(2 * DOC_UPDATE_CEILING_BYTES);
    expect(replica.claimDocUpdates(LAYER_A).map((c) => c.opId)).toEqual(['big-1', 'big-2']);
    // A claimed update is in flight, never claimed twice; the next claim is the one that did not fit.
    expect(replica.claimDocUpdates(LAYER_A).map((c) => c.opId)).toEqual(['big-3']);
    expect(replica.claimDocUpdates(LAYER_A)).toEqual([]);
    expect(replica.claimDocUpdates(LAYER_A, 1)).toEqual([]);
    expect(replica.outbox().docUpdates).toEqual({ pending: 0, inflight: 3, failed: 0 });
  });

  it.each([['the Hub numbered the pushed updates but the ack was lost', true], ['the push never reached the Hub', false]])(
    'replays the same updates once after a crash between claim and ack (%s), with no loss, reorder or duplicate row',
    async (_label, landed) => {
      const dir = mkdtempSync(join(tmpdir(), 'dude-annot-replay-'));
      dirs.push(dir);
      const file = join(dir, 'replica.db');
      const hub = new ScriptedHub();
      hub.addItem(hubItem('f1', { type: 'file' }));
      hub.addAttachment(pdfAttachment('att1', 'f1'), PDF_BYTES);
      const open = (): SaveSphereReplica => {
        const opened = openReplicaDatabase(file, { now: () => new Date(T0) });
        if (opened.status !== 'ready') throw new Error(opened.message);
        let n = 0;
        return createSaveSphereReplica({ db: opened.db, blobs: createMemoryBlobStore(), now: () => new Date(T0), newId: () => `id-${++n}` });
      };

      const before = open();
      before.markEnabled(); before.markConfirmed();
      expect(await createReplicaSyncDriver({ replica: before, hub, now: () => new Date(T0) }).syncOnce()).toMatchObject({ outcome: 'ok' });
      for (const [i, n] of [1, 2, 3].entries()) before.appendLocalUpdate(LAYER_A, bytesOf(n), { opId: `edit-${i + 1}` });
      // The crash: the driver had claimed the batch (in flight) and, maybe, the Hub had numbered it, then the process died before the ack.
      const claimed = before.claimDocUpdates(LAYER_A);
      expect(claimed.map((c) => c.opId)).toEqual(['edit-1', 'edit-2', 'edit-3']);
      if (landed) await hub.pushDocUpdates('f1', claimed.map((c) => Buffer.from(c.bytes).toString('base64')), LAYER_A);
      before.close();

      const after = open();
      closers.push(() => after.close());
      // Nothing was lost on disk, in order; the rows are still in flight and no one would push them until recovery.
      expect(pendingRows(after).map((r) => [r.local_id, r.state])).toEqual([[1, 'inflight'], [2, 'inflight'], [3, 'inflight']]);
      expect(after.materializeDoc(LAYER_A)?.pending.map((p) => [p.opId, hex(p.bytes)])).toEqual([['edit-1', '01'], ['edit-2', '02'], ['edit-3', '03']]);
      expect(after.docsWithPending()).toEqual([]);

      hub.wire.length = 0;
      const status = await createReplicaSyncDriver({ replica: after, hub, now: () => new Date(T0) }).syncOnce();
      expect(status).toMatchObject({ outcome: 'ok', error: null, docs: { pushed: 3 } });
      expect(hub.wire).toEqual([{ itemId: 'f1', docId: LAYER_A, updates: ['01', '02', '03'] }]);
      // The Hub holds each update exactly once, in order, whether or not it had already numbered them.
      expect(hub.docs.get(LAYER_A)?.entries.map((e) => hex(e.bytes))).toEqual(['01', '02', '03']);
      expect(pendingRows(after)).toEqual([]);
      expect(after.outbox().docUpdates).toEqual({ pending: 0, inflight: 0, failed: 0 });
      expect(after.materializeDoc(LAYER_A)).toMatchObject({ lastSeq: 3, pending: [] });
      expect(after.materializeDoc(LAYER_A)?.updates.map((u) => hex(u.bytes))).toEqual(['01', '02', '03']);
    },
  );

  it('releases a claimed batch when the push throws, so the next run sends it again in order', async () => {
    const { replica, hub, driver } = await synced();
    for (const n of [1, 2]) replica.appendLocalUpdate(LAYER_A, bytesOf(n));
    hub.failNext('pushDocUpdates', new HubApiError(503, 'unavailable', 'Down.'));
    const failed = await driver.syncOnce();
    expect(failed).toMatchObject({ outcome: 'failed', stoppedIn: 'docs-push', error: { kind: 'unavailable' } });
    expect(replica.outbox().docUpdates).toEqual({ pending: 2, inflight: 0, failed: 0 });
    expect(hub.docs.get(LAYER_A)).toBeUndefined();
    expect(await driver.syncOnce()).toMatchObject({ outcome: 'ok', docs: { pushed: 2 } });
    expect(hub.docs.get(LAYER_A)?.entries.map((e) => hex(e.bytes))).toEqual(['01', '02']);
  });

  it('does not let a Hub refusal of one layer block another: a 404 skips that layer (kept, with its error) and the next one is pushed', async () => {
    const { replica, hub, driver } = await synced((h) => h.addAttachment(pdfAttachment('att2', 'f1', bytesOf(4, 5)), bytesOf(4, 5)));
    const layerB = pdfAnnotationsDocId('att2', sha256Of(bytesOf(4, 5)));
    replica.appendLocalUpdate(LAYER_A, bytesOf(1));
    replica.appendLocalUpdate(layerB, bytesOf(2));
    // LAYER_A sorts before layerB (same edit time), so the first push is the refused one.
    expect(replica.docsWithPending().map((d) => d.docId)).toEqual([LAYER_A, layerB]);
    hub.failNext('pushDocUpdates', new HubApiError(404, 'not-found', 'No such layer.', 'not-found'));
    hub.wire.length = 0;
    const status = await driver.syncOnce();
    expect(status).toMatchObject({ outcome: 'ok', docs: { pushed: 1, skipped: 1 } });
    expect(hub.docs.get(layerB)?.entries.map((e) => hex(e.bytes))).toEqual(['02']);
    expect(hub.docs.get(LAYER_A)).toBeUndefined();
    // The refused layer keeps its edit for a later run and says why.
    expect(pendingRows(replica)).toEqual([{ doc_id: LAYER_A, item_id: 'f1', local_id: 1, state: 'pending' }]);
    expect(allRows(replica.db.prepare('SELECT last_error FROM docs WHERE doc_id = ?'), LAYER_A)).toEqual([{ last_error: 'not-found' }]);
  });

  it('fails one refused update for good (413) and keeps pushing the rest of the layer and the other layers, never resending the failed one', async () => {
    const { replica, hub, driver } = await synced();
    for (const n of [1, 2, 3]) replica.appendLocalUpdate(LAYER_A, bytesOf(n));
    hub.refuse = (b) => b[0] === 2;
    const status = await driver.syncOnce();
    expect(status).toMatchObject({ outcome: 'ok', docs: { pushed: 2, pushFailed: 1 } });
    expect(hub.docs.get(LAYER_A)?.entries.map((e) => hex(e.bytes))).toEqual(['01', '03']);
    expect(replica.outbox().docUpdates).toEqual({ pending: 0, inflight: 0, failed: 1 });
    // A failed update stays part of what the viewer shows and is never sent again.
    expect(replica.materializeDoc(LAYER_A)?.pending.map((p) => hex(p.bytes))).toEqual(['02']);
    hub.wire.length = 0;
    await driver.syncOnce();
    expect(hub.wire).toEqual([]);
  });
});

describe('one layer per exact file bytes', () => {
  const LAYER_NEW = pdfAnnotationsDocId('att1', SHA_B);

  it('keeps two layers of one attachment (a replaced file: different SHA-256) as separate documents with their own queues, bases and Hub numbers', async () => {
    const { replica, hub, driver } = await synced((h) => {
      h.acceptDocUpdates('f1', [bytesOf(70), bytesOf(71), bytesOf(72)], LAYER_A);
      h.acceptDocUpdates('f1', [bytesOf(80)], LAYER_NEW);
    });
    expect(LAYER_NEW).not.toBe(LAYER_A);
    expect(docRows(replica)).toEqual(expect.arrayContaining([
      expect.objectContaining({ doc_id: LAYER_A, item_id: 'f1', last_seq: 3 }),
      expect.objectContaining({ doc_id: LAYER_NEW, item_id: 'f1', last_seq: 1 }),
    ]));
    // Separate logs: nothing transfers between the layers.
    expect(replica.materializeDoc(LAYER_A)?.updates.map((u) => hex(u.bytes))).toEqual(['46', '47', '48']);
    expect(replica.materializeDoc(LAYER_NEW)?.updates.map((u) => hex(u.bytes))).toEqual(['50']);

    // Separate bases: a rebase of one leaves the other untouched.
    replica.applyDocSnapshot(LAYER_A, bytesOf(100), 3);
    expect(replica.materializeDoc(LAYER_A)).toMatchObject({ baseSeq: 3, updates: [] });
    expect(replica.materializeDoc(LAYER_NEW)).toMatchObject({ baseSeq: 0, snapshot: null, lastSeq: 1 });

    // Separate pending queues: each starts at local id 1 and is pushed under its own docId.
    replica.appendLocalUpdate(LAYER_A, bytesOf(1));
    replica.appendLocalUpdate(LAYER_NEW, bytesOf(2));
    replica.appendLocalUpdate(LAYER_NEW, bytesOf(3));
    expect(pendingRows(replica).map((r) => [r.doc_id === LAYER_A ? 'A' : 'B', r.local_id])).toEqual([['A', 1], ['B', 1], ['B', 2]]);
    hub.wire.length = 0;
    await driver.syncOnce();
    const byDoc = new Map(hub.wire.map((w) => [w.docId, w.updates]));
    expect(byDoc.get(LAYER_A)).toEqual(['01']);
    expect(byDoc.get(LAYER_NEW)).toEqual(['02', '03']);
    expect(hub.docs.get(LAYER_A)?.lastSeq).toBe(4);
    expect(hub.docs.get(LAYER_NEW)?.lastSeq).toBe(3);
  });

  it('treats the layers of two attachments of one item (and of two items) as unrelated documents', async () => {
    const { replica } = await synced();
    replica.applyFeedPage(page([feedEntry(90, 'item', 'f2'), feedEntry(91, 'attachment', 'att9')]), { items: [hubItem('f2', { type: 'file' })], attachments: [pdfAttachment('att9', 'f2')] });
    const other = pdfAnnotationsDocId('att9', SHA_A);
    replica.appendLocalUpdate(LAYER_A, bytesOf(1));
    replica.appendLocalUpdate(other, bytesOf(2));
    expect(replica.materializeDoc(LAYER_A)).toMatchObject({ itemId: 'f1' });
    expect(replica.materializeDoc(other)).toMatchObject({ itemId: 'f2' });
    expect(replica.docsWithPending().map((d) => [d.docId, d.itemId]).sort()).toEqual([[LAYER_A, 'f1'], [other, 'f2']].sort());
    // Purging one item takes only its own layer.
    replica.applyFeedPage(page([feedEntry(92, 'item', 'f2', 'delete')]), {});
    expect(docRows(replica).map((d) => d.doc_id)).toEqual([LAYER_A]);
    expect(replica.materializeDoc(other)).toBeNull();
  });
});

describe('a layer of a vault, unknown or trashed item', () => {
  const vaultFile = { ...hubItem('v1', { type: 'file' }), type: 'secure-note' } as unknown as ReturnType<typeof hubItem>;

  it('never stores an update for an unknown item or for an attachment this device does not hold, and a vault item has no attachment or layer here', () => {
    const { replica } = rig();
    const vaultAttachment = pdfAttachment('vatt', 'v1');
    const vaultLayer = pdfAnnotationsDocId('vatt', SHA_A);
    const applied = replica.applyFeedPage(page([feedEntry(1, 'item', 'v1'), feedEntry(2, 'attachment', 'vatt'), feedEntry(3, 'doc', vaultLayer, 'upsert', 4)]), { items: [vaultFile], attachments: [vaultAttachment] });
    expect(applied.refusedVault).toBe(1);
    expect(replica.getItem('v1')).toBeNull();
    expect(allRows(replica.db.prepare('SELECT 1 FROM attachments'))).toEqual([]);
    // The announced layer is ownerless forever (its attachment was dropped): it is never writable, pulled or pushed.
    expect(() => replica.appendLocalUpdate(vaultLayer, bytesOf(1))).toThrow(expect.objectContaining({ code: 'unknown-item' }));
    expect(() => replica.appendLocalUpdate(pdfAnnotationsDocId('never-seen', SHA_A), bytesOf(1))).toThrow(expect.objectContaining({ code: 'unknown-item' }));
    expect(() => replica.applyPulledUpdates(vaultLayer, [{ seq: 1, bytes: bytesOf(1) }], 1)).toThrow(expect.objectContaining({ code: 'unknown-item' }));
    expect(() => replica.applyDocSnapshot(vaultLayer, bytesOf(1), 1)).toThrow(expect.objectContaining({ code: 'unknown-item' }));
    expect(replica.planDocPulls().pull).toEqual([]);
    expect(allRows(replica.db.prepare('SELECT 1 FROM doc_pending'))).toEqual([]);
    expect(allRows(replica.db.prepare('SELECT 1 FROM doc_updates'))).toEqual([]);
  });

  it('makes no Hub document call for a vault or unknown layer across a whole run, and the ordinary layer beside it still syncs', async () => {
    const { replica, hub, driver } = await synced();
    const vaultLayer = pdfAnnotationsDocId('vatt', SHA_A);
    // The Hub never feeds a vault item; a hostile or buggy feed that names its layer anyway is inert.
    hub.attachments.set('vatt', pdfAttachment('vatt', 'v1'));
    hub.acceptDocUpdates('v1', [bytesOf(66)], vaultLayer);
    replica.appendLocalUpdate(LAYER_A, bytesOf(1));
    hub.docIdsSeen = [];
    hub.wire.length = 0;
    expect(await driver.syncOnce()).toMatchObject({ outcome: 'ok', docs: { skipped: 0 } });
    expect(hub.docIdsSeen).not.toContain(vaultLayer);
    expect(hub.wire.map((w) => w.docId)).toEqual([LAYER_A]);
    // Its row is only the ownerless announcement: no owner, no log, no snapshot, nothing pending.
    expect(replica.materializeDoc(vaultLayer)).toMatchObject({ itemId: '', lastSeq: 0, baseSeq: 0, snapshot: null, updates: [], pending: [] });
    expect(docRows(replica).filter((d) => d.doc_id === vaultLayer)).toEqual([expect.objectContaining({ item_id: null, last_seq: 0 })]);
  });

  it('keeps syncing the layer of a trashed item (a trash is recoverable: no edit is lost) and removes it only on the purge', async () => {
    const { replica, hub, driver } = await synced();
    hub.updateItem('f1', { trashedAt: T0 });
    replica.appendLocalUpdate(LAYER_A, bytesOf(1));
    await driver.syncOnce();
    expect(replica.getItem('f1')?.trashedAt).toBe(T0);
    expect(hub.docs.get(LAYER_A)?.entries.map((e) => hex(e.bytes))).toEqual(['01']);
    replica.appendLocalUpdate(LAYER_A, bytesOf(2));
    hub.purgeItem('f1');
    await driver.syncOnce();
    expect(docRows(replica)).toEqual([]);
    expect(allRows(replica.db.prepare('SELECT 1 FROM doc_pending'))).toEqual([]);
  });
});

describe('document ceilings on a layer', () => {
  it('accepts an update of exactly 256 KiB, refuses one byte more or an empty one, and stores nothing for a refusal', async () => {
    const { replica } = await synced();
    expect(replica.appendLocalUpdate(LAYER_A, new Uint8Array(DOC_UPDATE_CEILING_BYTES).fill(1))).toMatchObject({ localId: 1, duplicate: false });
    expect(() => replica.appendLocalUpdate(LAYER_A, new Uint8Array(DOC_UPDATE_CEILING_BYTES + 1))).toThrow(expect.objectContaining({ code: 'update-too-large' }));
    expect(() => replica.appendLocalUpdate(LAYER_A, new Uint8Array(0))).toThrow(expect.objectContaining({ code: 'invalid' }));
    expect(pendingRows(replica).map((r) => r.local_id)).toEqual([1]);
    // The next accepted update continues the numbering: a refusal leaves no gap.
    expect(replica.appendLocalUpdate(LAYER_A, bytesOf(2))).toMatchObject({ localId: 2 });
    expect(DOC_UPDATE_CEILING_BYTES).toBe(256 * 1024);
    expect(DOC_STATE_CEILING_BYTES).toBe(4 * 1024 * 1024);
  });

  it('refuses a snapshot over 4 MiB and leaves the layer exactly as it was (a state of 4 MiB is accepted)', async () => {
    const { replica } = await synced();
    replica.applyPulledUpdates(LAYER_A, [{ seq: 1, bytes: bytesOf(1) }], 1);
    replica.appendLocalUpdate(LAYER_A, bytesOf(2));
    expect(() => replica.applyDocSnapshot(LAYER_A, new Uint8Array(DOC_STATE_CEILING_BYTES + 1), 1)).toThrow(expect.objectContaining({ code: 'doc-too-large' }));
    expect(replica.materializeDoc(LAYER_A)).toMatchObject({ baseSeq: 0, snapshot: null, lastSeq: 1, updates: [expect.objectContaining({ seq: 1 })], pending: [expect.objectContaining({})] });
    replica.applyDocSnapshot(LAYER_A, new Uint8Array(DOC_STATE_CEILING_BYTES), 1);
    expect(replica.materializeDoc(LAYER_A)).toMatchObject({ baseSeq: 1, updates: [], pending: [expect.objectContaining({})] });
    expect(replica.materializeDoc(LAYER_A)?.snapshot?.byteLength).toBe(DOC_STATE_CEILING_BYTES);
  });

  it('rebases onto the Hub snapshot when a numbered update is over 256 KiB, instead of storing it', async () => {
    const { replica, hub, driver } = await synced((h) => {
      h.acceptDocUpdates('f1', [new Uint8Array(DOC_UPDATE_CEILING_BYTES + 1).fill(7)], LAYER_A);
    });
    expect(allRows(replica.db.prepare('SELECT 1 FROM doc_updates'))).toEqual([]);
    expect(replica.materializeDoc(LAYER_A)).toMatchObject({ baseSeq: 1, lastSeq: 1, updates: [] });
    expect(replica.materializeDoc(LAYER_A)?.snapshot?.byteLength).toBe(DOC_UPDATE_CEILING_BYTES + 1);
    expect(hub.docIdsSeen).toContain(LAYER_A);
    expect(replica.outbox().docUpdates).toEqual({ pending: 0, inflight: 0, failed: 0 });
  });

  it('reports a layer whose Hub state is over 4 MiB without storing it, and keeps its pending edits', async () => {
    const { replica, hub, driver } = await synced();
    replica.appendLocalUpdate(LAYER_A, bytesOf(2));
    hub.acceptDocUpdates('f1', [bytesOf(1)], LAYER_A);
    hub.compactDoc(LAYER_A);
    hub.snapshotOf = () => new Uint8Array(DOC_STATE_CEILING_BYTES + 1);
    const status = await driver.syncOnce();
    expect(replica.materializeDoc(LAYER_A)?.snapshot).toBeNull();
    expect(replica.materializeDoc(LAYER_A)?.baseSeq).toBe(0);
    expect(status.docs.snapshots).toBe(0);
    expect(status).toMatchObject({ outcome: 'ok', docs: { skipped: 1 } });
    expect(allRows(replica.db.prepare('SELECT last_error FROM docs WHERE doc_id = ?'), LAYER_A)).toEqual([{ last_error: 'doc-too-large' }]);
  });
});
