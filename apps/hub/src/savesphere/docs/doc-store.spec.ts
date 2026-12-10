import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { DOC_STATE_CEILING_BYTES, DOC_UPDATE_CEILING_BYTES, createNoteDoc, collectBlocks, blockIdOf, contentFragment, deriveBlockId, extractFromDoc } from '@dude-devtools/savesphere-doc';
import { DOC_BATCH_CEILING_BYTES, DocError } from './doc-store.js';
import type { DocAppliedEvent } from './doc-store.js';
import { T0, addParagraph, addWikilink, blocksOf, countRows, docFixture, replica } from './doc-test-helpers.js';
import type { DocFixture } from './doc-test-helpers.js';

const fixtures: DocFixture[] = [];
const make = (options: Parameters<typeof docFixture>[0] = {}): DocFixture => {
  const f = docFixture(options);
  fixtures.push(f);
  return f;
};
afterEach(() => { for (const f of fixtures.splice(0)) f.close(); });

const refusal = (run: () => unknown): DocError => {
  try { run(); } catch (error) { if (error instanceof DocError) return error; throw error; }
  throw new Error('expected a DocError');
};
const idsOf = (doc: Y.Doc): string[] => collectBlocks(contentFragment(doc)).map((b) => blockIdOf(b.element) ?? '');
const lastSeqOf = (f: DocFixture, id: string): number => (f.db.prepare('SELECT last_seq FROM doc_state WHERE item_id = ?').get(id) as { last_seq: number }).last_seq;

describe('document ceilings (PD-161)', () => {
  it('uses 4 MiB of state and 256 KiB per update, and 512 KiB per batch', () => {
    expect(DOC_STATE_CEILING_BYTES).toBe(4 * 1024 * 1024);
    expect(DOC_UPDATE_CEILING_BYTES).toBe(256 * 1024);
    expect(DOC_BATCH_CEILING_BYTES).toBe(512 * 1024);
  });

  it('refuses an update one byte over the ceiling before it is read, and reads one exactly at it', () => {
    const f = make();
    const id = f.note('a');
    const over = refusal(() => f.store.applyUpdate(id, new Uint8Array(DOC_UPDATE_CEILING_BYTES + 1), null));
    expect(over).toMatchObject({ code: 'update-too-large', bytes: DOC_UPDATE_CEILING_BYTES + 1, limit: DOC_UPDATE_CEILING_BYTES });
    // At the ceiling the bytes are decoded (and, being garbage, are invalid): the size was not what refused them.
    expect(refusal(() => f.store.applyUpdate(id, new Uint8Array(DOC_UPDATE_CEILING_BYTES).fill(255), null)).code).toBe('invalid-update');
    expect(countRows(f.db, 'doc_updates')).toBe(0);
  });

  it('accepts an update exactly at the limit and refuses one byte less room, storing nothing', () => {
    const r = replica();
    const [update] = r.edit((frag) => { addParagraph(frag, 'b1', 'x'.repeat(2000)); });
    const size = update!.byteLength;
    const exact = make({ limits: { updateBytes: size } });
    const a = exact.note('a');
    expect(exact.store.applyUpdate(a, update!, null)).toEqual({ seq: 1, duplicate: false });
    const tight = make({ limits: { updateBytes: size - 1 } });
    const b = tight.note('b');
    expect(refusal(() => tight.store.applyUpdate(b, update!, null))).toMatchObject({ code: 'update-too-large', bytes: size, limit: size - 1 });
    expect(countRows(tight.db, 'doc_updates')).toBe(0);
    expect(tight.store.getState(b).seq).toBe(0);
    expect(tight.audits).toEqual([expect.objectContaining({ event: 'savesphere.doc-refused', outcome: 'denied', detail: { itemId: b, reason: 'update-too-large', bytes: size, limit: size - 1 } })]);
  });

  it('refuses a change that would push the merged state over the ceiling and keeps the document as it was', () => {
    const r = replica();
    const [first] = r.edit((frag) => { addParagraph(frag, 'b1', 'x'.repeat(3000)); });
    const [second] = r.edit((frag) => { addParagraph(frag, 'b2', 'y'.repeat(3000)); });
    const measure = make();
    const m = measure.note('m');
    measure.store.applyUpdate(m, first!, null);
    measure.store.applyUpdate(m, second!, null);
    const bytes = measure.store.getState(m).bytes;
    expect(bytes).toBe(Y.encodeStateAsUpdate(r.doc).byteLength);

    const exact = make({ limits: { stateBytes: bytes } });
    const e = exact.note('e');
    exact.store.applyUpdate(e, first!, null);
    expect(exact.store.applyUpdate(e, second!, null).seq).toBe(2);

    const tight = make({ limits: { stateBytes: bytes - 1 } });
    const t = tight.note('t');
    tight.store.applyUpdate(t, first!, null);
    const before = tight.store.getState(t);
    expect(refusal(() => tight.store.applyUpdate(t, second!, null))).toMatchObject({ code: 'doc-too-large', bytes, limit: bytes - 1 });
    const after = tight.store.getState(t);
    expect(after.seq).toBe(1);
    expect(Buffer.from(after.state).equals(Buffer.from(before.state))).toBe(true);
    expect(countRows(tight.db, 'doc_updates', t)).toBe(1);
    expect(tight.audits.map((a) => a.detail)).toEqual([{ itemId: t, reason: 'doc-too-large', bytes, limit: bytes - 1 }]);
    // The refused update left no trace in memory either: a smaller edit still applies as the next number.
    const [small] = replica(before.state).edit((frag) => { addParagraph(frag, 'b3', 'z'); });
    expect(tight.store.applyUpdate(t, small!, null).seq).toBe(2);
  });

  it('refuses a batch over 512 KiB in total, and a batch exactly at the limit applies', () => {
    const r = replica();
    const updates = [
      ...r.edit((frag) => { addParagraph(frag, 'b1', 'one'); }),
      ...r.edit((frag) => { addParagraph(frag, 'b2', 'two'); }),
    ];
    const total = updates.reduce((sum, u) => sum + u.byteLength, 0);
    const exact = make({ limits: { batchBytes: total } });
    const a = exact.note('a');
    expect(exact.store.batchPush(a, updates, 'd1')).toMatchObject({ lastSeq: 2 });
    const tight = make({ limits: { batchBytes: total - 1 } });
    const b = tight.note('b');
    expect(refusal(() => tight.store.batchPush(b, updates, 'd1'))).toMatchObject({ code: 'batch-too-large', bytes: total, limit: total - 1 });
    expect(countRows(tight.db, 'doc_updates')).toBe(0);
  });
});

describe('numbering, merging and replay', () => {
  it('numbers updates per document and converges concurrent writers through real Yjs', () => {
    const f = make();
    const id = f.note('a');
    const other = f.note('b');
    const base = replica();
    const [seed] = base.edit((frag) => { addParagraph(frag, 'b1', 'shared'); });
    expect(f.store.applyUpdate(id, seed!, 'd1')).toEqual({ seq: 1, duplicate: false });
    expect(f.store.applyUpdate(other, seed!, 'd1').seq).toBe(1); // numbering is per document

    const laptop = replica(f.store.getState(id).state);
    const phone = replica(f.store.getState(id).state);
    const fromLaptop = laptop.edit((frag) => { addParagraph(frag, 'l1', 'from the laptop'); });
    const fromPhone = phone.edit((frag) => { addParagraph(frag, 'p1', 'from the phone'); });
    expect(f.store.applyUpdate(id, fromLaptop[0]!, 'laptop').seq).toBe(2);
    expect(f.store.applyUpdate(id, fromPhone[0]!, 'phone').seq).toBe(3);

    const hub = replica(f.store.getState(id).state);
    Y.applyUpdate(laptop.doc, f.store.diffSince(id, Y.encodeStateVector(laptop.doc)));
    Y.applyUpdate(phone.doc, f.store.diffSince(id, Y.encodeStateVector(phone.doc)));
    const texts = (d: Y.Doc): string[] => extractFromDoc(d).passages.map((p) => p.text).sort();
    expect(texts(hub.doc)).toEqual(['from the laptop', 'from the phone', 'shared']);
    expect(texts(laptop.doc)).toEqual(texts(hub.doc));
    expect(texts(phone.doc)).toEqual(texts(hub.doc));
    expect(idsOf(laptop.doc)).toEqual(idsOf(phone.doc));
    expect(lastSeqOf(f, id)).toBe(3);
  });

  it('answers a replayed update as a duplicate without consuming a number or growing the log', () => {
    const f = make();
    const id = f.note('a');
    const [update] = replica().edit((frag) => { addParagraph(frag, 'b1', 'once'); });
    expect(f.store.applyUpdate(id, update!, 'd1').seq).toBe(1);
    expect(f.store.applyUpdate(id, update!, 'd1')).toEqual({ seq: 1, duplicate: true });
    expect(countRows(f.db, 'doc_updates', id)).toBe(1);
  });

  it('pulls the log after a sequence number, in order, with its writer and origin', () => {
    const f = make();
    const id = f.note('a');
    const r = replica();
    const updates = ['one', 'two', 'three'].flatMap((text, i) => r.edit((frag) => { addParagraph(frag, `b${i}`, text); }));
    updates.forEach((u, i) => f.store.applyUpdate(id, u, i === 1 ? null : 'd1'));
    const all = f.store.pullUpdates(id, 0);
    expect(all.updates.map((u) => u.seq)).toEqual([1, 2, 3]);
    expect(all.updates.map((u) => u.deviceId)).toEqual(['d1', null, 'd1']);
    expect(all.updates.every((u) => u.origin === 'client')).toBe(true);
    expect(all).toMatchObject({ lastSeq: 3, hasMore: false });
    const page = f.store.pullUpdates(id, 1, 1);
    expect(page.updates.map((u) => u.seq)).toEqual([2]);
    expect(page.hasMore).toBe(true);
    expect(f.store.pullUpdates(id, 3).updates).toEqual([]);
    const rebuilt = createNoteDoc();
    for (const u of all.updates) Y.applyUpdate(rebuilt, u.update);
    expect(extractFromDoc(rebuilt).passages.map((p) => p.text)).toEqual(['one', 'two', 'three']);
  });

  it('applies a batch atomically: a bad update rolls the whole batch back and its numbers are reused', () => {
    const f = make();
    const id = f.note('a');
    const r = replica();
    const good = r.edit((frag) => { addParagraph(frag, 'b1', 'good'); });
    expect(refusal(() => f.store.batchPush(id, [...good, new Uint8Array([255, 255, 255, 255])], 'd1')).code).toBe('invalid-update');
    expect(countRows(f.db, 'doc_updates', id)).toBe(0);
    expect(f.store.getState(id).seq).toBe(0);
    expect(f.store.batchPush(id, good, 'd1')).toMatchObject({ lastSeq: 1, results: [{ seq: 1, duplicate: false }] });
  });

  it('rejects an unknown item and an item that has no body', () => {
    const f = make();
    const file = f.note('f', 'file');
    const [update] = replica().edit((frag) => { addParagraph(frag, 'b1', 'x'); });
    expect(refusal(() => f.store.applyUpdate('ghost', update!, null)).code).toBe('not-found');
    expect(refusal(() => f.store.applyUpdate(file, update!, null)).code).toBe('unsupported-type');
    expect(refusal(() => f.store.getState(file)).code).toBe('unsupported-type');
    expect(countRows(f.db, 'doc_state')).toBe(0);
  });

  it('seeds an empty document for a new note and keeps it across a reload', () => {
    const f = make();
    const id = f.note('a');
    expect(f.store.ensureDoc(id)).toBe(0);
    expect(f.store.ensureDoc(id)).toBe(0);
    const state = f.store.getState(id);
    expect(state.seq).toBe(0);
    expect(extractFromDoc(replica(state.state).doc)).toEqual({ passages: [], links: [] });
    expect(countRows(f.db, 'doc_state', id)).toBe(1);
  });

  it('keeps only the documents it can hold in memory and reloads an evicted one exactly', () => {
    const f = make({ cacheSize: 1 });
    const a = f.note('a');
    const b = f.note('b');
    const ra = replica();
    const rb = replica();
    f.store.applyUpdate(a, ra.edit((frag) => { addParagraph(frag, 'a1', 'alpha'); })[0]!, 'd1');
    f.store.applyUpdate(b, rb.edit((frag) => { addParagraph(frag, 'b1', 'beta'); })[0]!, 'd1');
    f.store.applyUpdate(a, ra.edit((frag) => { addParagraph(frag, 'a2', 'alpha two'); })[0]!, 'd1');
    expect(extractFromDoc(replica(f.store.getState(a).state).doc).passages.map((p) => p.text)).toEqual(['alpha', 'alpha two']);
    expect(f.store.getState(b).seq).toBe(1);
  });
});

describe('block-ID repair on open (PD-162)', () => {
  function withDuplicates(f: DocFixture, id: string): void {
    const r = replica();
    const [update] = r.edit((frag) => {
      addParagraph(frag, 'dup', 'first');
      addParagraph(frag, 'dup', 'second');
      addParagraph(frag, 'dup', 'third');
      addParagraph(frag, 'solo', 'unique');
    });
    f.store.ensureDoc(id);
    // Stored as an earlier writer (a replica that never repaired) would have left it: bypass the repair of a first load.
    const state = Y.encodeStateAsUpdate(r.doc);
    f.db.prepare('UPDATE doc_state SET state = ?, state_bytes = ?, last_seq = 1 WHERE item_id = ?').run(state, state.byteLength, id);
    f.db.prepare("INSERT INTO doc_updates(doc_id, item_id, seq, update_bytes, bytes, device_id, at) VALUES(?, ?, 1, ?, ?, 'd1', ?)").run(`note-body:${id}`, id, update!, update!.byteLength, new Date(T0).toISOString());
    f.store.evict(id);
  }

  it('repairs duplicates on the first load with derived IDs and stores the repair as a Hub-authored update', () => {
    const f = make();
    const id = f.note('a');
    withDuplicates(f, id);
    const events: DocAppliedEvent[] = [];
    f.store.onApplied((e) => events.push(e));
    const state = f.store.getState(id);
    expect(state.seq).toBe(2);
    const doc = replica(state.state).doc;
    expect(idsOf(doc)).toEqual(['dup', deriveBlockId('dup', 1), deriveBlockId('dup', 2), 'solo']);
    const row = f.db.prepare('SELECT origin, device_id FROM doc_updates WHERE item_id = ? AND seq = 2').get(id);
    expect(row).toEqual({ origin: 'hub-repair', device_id: null });
    expect(events).toEqual([expect.objectContaining({ itemId: id, seq: 2, origin: 'hub-repair', deviceId: null })]);
    expect(f.audits).toEqual([expect.objectContaining({ event: 'savesphere.doc-repaired', outcome: 'success', detail: { itemId: id, repaired: 2, seq: 2 } })]);
    // A replica that pulls the log applies the repair like any update and arrives at the same IDs.
    const pulled = createNoteDoc();
    for (const u of f.store.pullUpdates(id, 0).updates) Y.applyUpdate(pulled, u.update);
    expect(idsOf(pulled)).toEqual(idsOf(doc));
  });

  it('is deterministic across Hubs and idempotent on every later open', () => {
    const one = make();
    const two = make();
    withDuplicates(one, one.note('a'));
    withDuplicates(two, two.note('a'));
    expect(idsOf(replica(one.store.getState('a').state).doc)).toEqual(idsOf(replica(two.store.getState('a').state).doc));
    one.store.evict('a');
    expect(one.store.getState('a').seq).toBe(2); // already repaired: no further update
    expect(one.store.pullUpdates('a', 0).updates).toHaveLength(2);
    expect(one.audits).toHaveLength(1);
  });

  it('repairs a duplicate that a live update introduced when the document is next opened', () => {
    const f = make();
    const id = f.note('a');
    const left = replica();
    const right = replica();
    const [seed] = left.edit((frag) => { addParagraph(frag, 'b1', 'seed'); });
    f.store.applyUpdate(id, seed!, 'd1');
    Y.applyUpdate(right.doc, seed!);
    // Two replicas insert a paragraph that carries the same ID (a concurrent split or paste).
    const a = left.edit((frag) => { addParagraph(frag, 'same', 'from left'); });
    const b = right.edit((frag) => { addParagraph(frag, 'same', 'from right'); });
    f.store.applyUpdate(id, a[0]!, 'd1');
    f.store.applyUpdate(id, b[0]!, 'd2');
    expect(f.store.getState(id).seq).toBe(4);
    expect(new Set(idsOf(replica(f.store.getState(id).state).doc)).size).toBe(3);
  });
});

describe('rebasing replicas', () => {
  it('returns the merged state with its sequence number, which a replica can rebase onto and then pull from', () => {
    const f = make();
    const id = f.note('a');
    const r = replica();
    f.store.applyUpdate(id, r.edit((frag) => { addParagraph(frag, 'b1', 'one'); })[0]!, 'd1');
    f.store.applyUpdate(id, r.edit((frag) => { addParagraph(frag, 'b2', 'two'); })[0]!, 'd1');
    const base = f.store.getState(id);
    expect(base.seq).toBe(2);
    expect(base.bytes).toBe(base.state.byteLength);
    f.store.applyUpdate(id, r.edit((frag) => { addParagraph(frag, 'b3', 'three'); })[0]!, 'd1');
    const rebased = replica(base.state);
    for (const u of f.store.pullUpdates(id, base.seq).updates) Y.applyUpdate(rebased.doc, u.update);
    expect(extractFromDoc(rebased.doc).passages.map((p) => p.text)).toEqual(['one', 'two', 'three']);
  });
});

describe('applied-update events', () => {
  it('fires after the commit with the writer source, never for a refused update', () => {
    const f = make();
    const id = f.note('a');
    const events: DocAppliedEvent[] = [];
    f.store.onApplied((e) => events.push(e));
    const source = { socket: 1 };
    const [update] = replica().edit((frag) => { addParagraph(frag, 'b1', 'x'); });
    f.store.applyUpdate(id, update!, 'd1', { source });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ itemId: id, seq: 1, origin: 'client', deviceId: 'd1' });
    expect(events[0]!.source).toBe(source);
    refusal(() => f.store.applyUpdate(id, new Uint8Array([9, 9]), 'd1'));
    f.store.applyUpdate(id, update!, 'd1'); // a replay
    expect(events).toHaveLength(1);
  });
});

describe('idle snapshots (PD-166)', () => {
  const MIN = 60_000;

  it('snapshots once after five quiet minutes, never while clean, and again only after new edits and another quiet period', () => {
    const f = make();
    const id = f.note('a');
    const r = replica();
    f.store.applyUpdate(id, r.edit((frag) => { addParagraph(frag, 'b1', 'draft'); })[0]!, 'd1');
    expect(f.store.snapshotIfIdle(f.clock.t + 4 * MIN)).toBe(0);
    expect(f.store.snapshotIfIdle(f.clock.t + 5 * MIN)).toBe(1);
    const snapshot = f.db.prepare('SELECT id, seq, kind, bytes, created_at FROM doc_snapshots WHERE item_id = ?').get(id) as { id: string; seq: number; kind: string; bytes: number; created_at: string };
    expect(snapshot).toMatchObject({ seq: 1, kind: 'idle', created_at: new Date(T0 + 5 * MIN).toISOString() });
    expect(snapshot.bytes).toBe(f.store.getState(id).bytes);
    expect(f.store.snapshotIfIdle(f.clock.t + 30 * MIN)).toBe(0); // nothing changed since
    f.clock.t = T0 + 6 * MIN;
    f.store.applyUpdate(id, r.edit((frag) => { addParagraph(frag, 'b2', 'more'); })[0]!, 'd1');
    expect(f.store.snapshotIfIdle(T0 + 10 * MIN)).toBe(0); // only four minutes since this edit
    expect(f.store.snapshotIfIdle(T0 + 11 * MIN)).toBe(1);
    expect(countRows(f.db, 'doc_snapshots', id)).toBe(2);
  });

  it('records named and pre-restore snapshots as covered, so the sweep does not repeat them', () => {
    const f = make();
    const id = f.note('a');
    f.store.applyUpdate(id, replica().edit((frag) => { addParagraph(frag, 'b1', 'x'); })[0]!, 'd1');
    const named = f.store.createSnapshot(id, 'named', { label: 'Before edits' });
    expect(f.db.prepare('SELECT kind, label, seq FROM doc_snapshots WHERE id = ?').get(named)).toEqual({ kind: 'named', label: 'Before edits', seq: 1 });
    expect(f.store.snapshotIfIdle(T0 + 60 * MIN)).toBe(0);
  });
});

describe('importUpdates (capture body)', () => {
  it('writes a new document quietly: numbered updates, the merged state, no events and no snapshot', () => {
    const f = make();
    const events: DocAppliedEvent[] = [];
    f.store.onApplied((e) => events.push(e));
    const id = f.note('a', 'bookmark');
    const r = replica();
    const updates = [...r.edit((frag) => { addParagraph(frag, 'b1', 'one'); }), ...r.edit((frag) => { addParagraph(frag, 'b2', 'two'); })];
    f.store.importUpdates(id, updates, T0);
    expect(lastSeqOf(f, id)).toBe(updates.length);
    expect(countRows(f.db, 'doc_updates', id)).toBe(updates.length);
    expect(countRows(f.db, 'doc_snapshots', id)).toBe(0);
    expect(events).toEqual([]);
    const doc = createNoteDoc();
    Y.applyUpdate(doc, f.store.getState(id).state);
    expect(idsOf(doc)).toEqual(['b1', 'b2']);
  });

  it('refuses a document that already has edits, and a note-less item type', () => {
    const f = make();
    const id = f.note('a');
    f.store.applyUpdate(id, replica().edit((frag) => { addParagraph(frag, 'b1', 'x'); })[0]!, 'd1');
    const [update] = replica().edit((frag) => { addParagraph(frag, 'b2', 'y'); });
    expect(refusal(() => f.store.importUpdates(id, [update!], T0)).code).toBe('invalid-update');
    const file = f.note('f', 'file');
    expect(() => f.store.importUpdates(file, [update!], T0)).toThrow();
  });

  it('checks the update and state ceilings before writing anything', () => {
    const [update] = replica().edit((frag) => { addParagraph(frag, 'b1', 'x'.repeat(2000)); });
    const size = update!.byteLength;
    const small = make({ limits: { updateBytes: size - 1 } });
    const a = small.note('a');
    expect(refusal(() => small.store.importUpdates(a, [update!], T0)).code).toBe('update-too-large');
    expect(small.store.limits.updateBytes).toBe(size - 1);
    expect(countRows(small.db, 'doc_updates')).toBe(0);
    const tiny = make({ limits: { stateBytes: 100 } });
    const b = tiny.note('b');
    expect(refusal(() => tiny.store.importUpdates(b, [update!], T0)).code).toBe('doc-too-large');
    expect(countRows(tiny.db, 'doc_updates')).toBe(0);
  });
});
