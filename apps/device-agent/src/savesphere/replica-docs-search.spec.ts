import { afterEach, describe, expect, it } from 'vitest';
import { DOC_STATE_CEILING_BYTES, DOC_UPDATE_CEILING_BYTES } from './ceilings.js';
import { ackPending, append, compact, emptyLog, lastSeq, materialize, queuePending } from './update-log.js';
import type { UpdateLog } from './update-log.js';
import { T0, bytesOf, feedEntry, hubAttachment, hubItem, makeReplica, sha256Of } from './replica-fixtures.js';
import type { SaveSphereReplica } from './replica.js';

const closers: Array<() => void> = [];
afterEach(() => { while (closers.length > 0) closers.pop()?.(); });
function setup(): ReturnType<typeof makeReplica> {
  const made = makeReplica();
  closers.push(made.close);
  return made;
}
const page = (entries: ReturnType<typeof feedEntry>[]) => ({ entries, nextSeq: entries[entries.length - 1]?.seq ?? 0, headSeq: entries[entries.length - 1]?.seq ?? 0 });
function withItems(replica: SaveSphereReplica, items: ReturnType<typeof hubItem>[]): void {
  replica.applyFeedPage(page(items.map((it, i) => feedEntry(i + 1, 'item', it.id))), { items });
}
const para = (blockId: string, text: string, kind = 'paragraph') => ({ blockId, kind, text });
const hex = (b: Uint8Array | null): string => (b === null ? 'null' : Buffer.from(b).toString('hex'));

describe('documents: opaque bytes, the Hub-numbered log, rebase and pending locals', () => {
  it('stores bytes it never decodes, in order, and materializes snapshot then log then pending', () => {
    const { replica } = setup();
    withItems(replica, [hubItem('n')]);
    expect(replica.applyPulledUpdates('n', [{ seq: 1, bytes: bytesOf(1) }, { seq: 2, bytes: bytesOf(2) }], 2)).toMatchObject({ appended: 2, gap: false, lastSeq: 2 });
    const a = replica.appendLocalUpdate('n', bytesOf(0, 255, 7));
    replica.appendLocalUpdate('n', bytesOf(9));
    const doc = replica.materializeDoc('n');
    expect(doc?.snapshot).toBeNull();
    expect(doc?.updates.map((u) => [u.seq, hex(u.bytes)])).toEqual([[1, '01'], [2, '02']]);
    expect(doc?.pending.map((p) => hex(p.bytes))).toEqual(['00ff07', '09']);
    expect(doc?.pending[0].opId).toBe(a.opId);
    expect(doc?.lastSeq).toBe(2);
  });

  it('ignores a repeat, stops at a gap and flags the document as needing a re-derive', () => {
    const { replica } = setup();
    withItems(replica, [hubItem('n')]);
    replica.applyPulledUpdates('n', [{ seq: 1, bytes: bytesOf(1) }], 1);
    expect(replica.applyPulledUpdates('n', [{ seq: 1, bytes: bytesOf(1) }, { seq: 2, bytes: bytesOf(2) }], 2)).toMatchObject({ appended: 1, duplicates: 1 });
    expect(replica.applyPulledUpdates('n', [{ seq: 5, bytes: bytesOf(5) }], 9)).toMatchObject({ appended: 0, gap: true, lastSeq: 2 });
    expect(replica.staleDerivedDocs()).toEqual(['n']);
    replica.replaceDerived('n', { passages: [para('b1', 'hello')], links: [] });
    expect(replica.staleDerivedDocs()).toEqual([]);
    expect(replica.planDocPulls().pull).toEqual([{ itemId: 'n', docId: 'note-body:n', kind: 'note-body', afterSeq: 2 }]);
  });

  it('rebases onto a snapshot, keeps the pending local updates after it, and refuses an older snapshot', () => {
    const { replica } = setup();
    withItems(replica, [hubItem('n')]);
    replica.applyPulledUpdates('n', [1, 2, 3].map((s) => ({ seq: s, bytes: bytesOf(s) })), 3);
    replica.appendLocalUpdate('n', bytesOf(77));
    replica.applyDocSnapshot('n', bytesOf(100, 101), 5);
    let doc = replica.materializeDoc('n');
    expect(doc).toMatchObject({ baseSeq: 5, lastSeq: 5 });
    expect(hex(doc?.snapshot ?? null)).toBe('6465');
    expect(doc?.updates).toEqual([]);
    expect(doc?.pending.map((p) => hex(p.bytes))).toEqual(['4d']);
    expect(() => replica.applyDocSnapshot('n', bytesOf(1), 4)).toThrow(expect.objectContaining({ code: 'stale-snapshot' }));
    // Updates after the snapshot continue the log; a snapshot below the log's end keeps the later entries.
    replica.applyPulledUpdates('n', [6, 7].map((s) => ({ seq: s, bytes: bytesOf(s) })), 7);
    replica.applyDocSnapshot('n', bytesOf(200), 6);
    doc = replica.materializeDoc('n');
    expect(doc?.updates.map((u) => u.seq)).toEqual([7]);
    expect(doc).toMatchObject({ baseSeq: 6, lastSeq: 7 });
  });

  it('matches the pure update-log model through a mixed sequence (the 863 semantics, now in rows)', () => {
    const { replica } = setup();
    withItems(replica, [hubItem('n')]);
    let model: UpdateLog = emptyLog('n');
    const check = (): void => {
      const doc = replica.materializeDoc('n');
      expect(doc?.lastSeq ?? 0).toBe(lastSeq(model));
      expect((doc === null ? [] : [...(doc.snapshot ? [doc.snapshot] : []), ...doc.updates.map((u) => u.bytes), ...doc.pending.map((p) => p.bytes)]).map(hex)).toEqual(materialize(model).map(hex));
    };
    for (let i = 1; i <= 4; i++) { replica.applyPulledUpdates('n', [{ seq: i, bytes: bytesOf(i) }], i); model = (append(model, i, bytesOf(i)) as { log: UpdateLog }).log; check(); }
    const local = replica.appendLocalUpdate('n', bytesOf(50), { opId: 'op-a' });
    model = (queuePending(model, local.opId, bytesOf(50)) as { log: UpdateLog }).log; check();
    replica.applyDocSnapshot('n', bytesOf(60, 61), 6);
    model = (compact(model, bytesOf(60, 61), 6) as { log: UpdateLog }).log; check();
    replica.applyPulledUpdates('n', [{ seq: 7, bytes: bytesOf(7) }], 7);
    model = (append(model, 7, bytesOf(7)) as { log: UpdateLog }).log; check();
    // The pushed update is acknowledged; its numbered copy returns through the pull.
    replica.ackDocUpdates('n', ['op-a'], 8);
    model = (ackPending(model, ['op-a']) as { log: UpdateLog }).log;
    replica.applyPulledUpdates('n', [{ seq: 8, bytes: bytesOf(50) }], 8);
    model = (append(model, 8, bytesOf(50)) as { log: UpdateLog }).log;
    check();
    expect(replica.materializeDoc('n')?.pending).toEqual([]);
  });

  it('enforces the 256 KiB update ceiling and the 4 MiB state ceiling to the byte', () => {
    const { replica } = setup();
    withItems(replica, [hubItem('n')]);
    expect(() => replica.appendLocalUpdate('n', new Uint8Array(DOC_UPDATE_CEILING_BYTES))).not.toThrow();
    expect(() => replica.appendLocalUpdate('n', new Uint8Array(DOC_UPDATE_CEILING_BYTES + 1))).toThrow(expect.objectContaining({ code: 'update-too-large' }));
    expect(replica.applyPulledUpdates('n', [{ seq: 1, bytes: new Uint8Array(DOC_UPDATE_CEILING_BYTES + 1) }], 1)).toMatchObject({ tooLarge: true, appended: 0 });
    expect(() => replica.applyDocSnapshot('n', new Uint8Array(DOC_STATE_CEILING_BYTES), 1)).not.toThrow();
    expect(() => replica.applyDocSnapshot('n', new Uint8Array(DOC_STATE_CEILING_BYTES + 1), 2)).toThrow(expect.objectContaining({ code: 'doc-too-large' }));
  });

  it('claims pending updates in one 512 KiB batch, releases, acknowledges and parks refused ones as failed', () => {
    const { replica } = setup();
    withItems(replica, [hubItem('n')]);
    const big = new Uint8Array(200 * 1024);
    const ids = [1, 2, 3, 4].map(() => replica.appendLocalUpdate('n', big).opId);
    const first = replica.claimDocUpdates('n');
    expect(first.map((b) => b.opId)).toEqual(ids.slice(0, 2));
    expect(replica.outbox().docUpdates).toEqual({ pending: 2, inflight: 2, failed: 0 });
    replica.releaseDocUpdates(ids.slice(0, 2));
    expect(replica.recoverInflight()).toBe(0);
    replica.ackDocUpdates('n', ids.slice(0, 2), 2);
    replica.failDocUpdates('n', [ids[2]], 'update-too-large');
    expect(replica.outbox().docUpdates).toEqual({ pending: 1, inflight: 0, failed: 1 });
    expect(replica.materializeDoc('n')?.pending.map((p) => p.opId)).toEqual([ids[2], ids[3]]);
    expect(replica.itemsWithPendingDocs()).toEqual(['n']);
  });

  it('is idempotent for a repeated opId and refuses unknown items, files and vault-shaped targets', () => {
    const { replica } = setup();
    withItems(replica, [hubItem('n'), hubItem('f', { type: 'file' })]);
    const one = replica.appendLocalUpdate('n', bytesOf(1), { opId: 'same' });
    expect(replica.appendLocalUpdate('n', bytesOf(1), { opId: 'same' })).toMatchObject({ duplicate: true, localId: one.localId });
    expect(replica.outbox().docUpdates.pending).toBe(1);
    expect(() => replica.appendLocalUpdate('ghost', bytesOf(1))).toThrow(expect.objectContaining({ code: 'unknown-item' }));
    expect(() => replica.appendLocalUpdate('f', bytesOf(1))).toThrow(expect.objectContaining({ code: 'not-a-note' }));
    expect(() => replica.applyDocSnapshot('f', bytesOf(1), 1)).toThrow(expect.objectContaining({ code: 'not-a-note' }));
    expect(() => replica.replaceDerived('ghost', { passages: [], links: [] })).toThrow(expect.objectContaining({ code: 'unknown-item' }));
  });

  it('stores writer-supplied passages and links, replaces them wholesale and lets the Hub\'s derived links win', () => {
    const { replica } = setup();
    withItems(replica, [hubItem('a'), hubItem('b', { title: 'Beta' })]);
    replica.appendLocalUpdate('a', bytesOf(1), { derived: { passages: [para('p1', 'alpha text'), para('p2', 'second')], links: [{ blockId: 'p1', targetItemId: 'b', targetBlockId: 'p9', label: 'beta' }] } });
    expect(replica.search('alpha').results[0].snippet).toMatchObject({ blockId: 'p1', kind: 'paragraph', text: 'alpha text' });
    expect(replica.backlinks('b')).toMatchObject([{ fromItemId: 'a', fromBlockId: 'p1', toBlockId: 'p9', kind: 'wikilink' }]);
    replica.appendLocalUpdate('a', bytesOf(2), { derived: { passages: [para('p1', 'gamma only')], links: [] } });
    expect(replica.search('alpha').results).toEqual([]);
    expect(replica.search('gamma').results).toHaveLength(1);
    expect(replica.backlinks('b')).toEqual([]);
    // A local link, then the Hub's wikilink for the same item replaces it (no double count).
    replica.replaceDerived('a', { passages: [para('p1', 'gamma only')], links: [{ blockId: 'p1', targetItemId: 'b' }] });
    replica.applyFeedPage({ entries: [feedEntry(50, 'link', 'hl')], nextSeq: 50, headSeq: 50 }, {
      links: [{ id: 'hl', kind: 'wikilink', source: 'wikilink', fromItemId: 'a', fromBlockId: 'p1', toItemId: 'b', toBlockId: null, targetText: null, label: null, createdAt: T0 }],
    });
    expect(replica.backlinks('b')).toHaveLength(1);
    expect(replica.backlinks('b')[0].linkId).toBe('hl');
    expect(() => replica.replaceDerived('a', { passages: new Array(10_001).fill(para('p', 'x')), links: [] })).toThrow(expect.objectContaining({ code: 'limit' }));
  });

  it('stores a handwriting (`ink`) passage into the FTS index, finds it with its block anchor, and stores none for a vault item (Milestone 973)', () => {
    const { replica } = setup();
    const vault = { ...hubItem('v1'), type: 'secure-note' } as unknown as ReturnType<typeof hubItem>;
    replica.applyFeedPage(page([feedEntry(1, 'item', 'a'), feedEntry(2, 'item', 'v1')]), { items: [hubItem('a'), vault] });
    replica.appendLocalUpdate('a', bytesOf(1), { derived: { passages: [para('p1', 'plain words'), para('ink1', 'quokka itinerary', 'ink')], links: [] } });
    expect(replica.search('quokka').results[0].snippet).toMatchObject({ blockId: 'ink1', kind: 'ink', text: 'quokka itinerary' });
    // the vault item never reached the replica, so a passage for it has no place to go and is not searchable
    expect(replica.getItem('v1')).toBeNull();
    expect(() => replica.replaceDerived('v1', { passages: [para('ink1', 'zebracrossing', 'ink')], links: [] })).toThrow(expect.objectContaining({ code: 'unknown-item' }));
    expect(replica.search('zebracrossing').results).toEqual([]);
  });
});

describe('search and list', () => {
  function library(replica: SaveSphereReplica): void {
    withItems(replica, [
      hubItem('1', { title: 'Cafe notes', tags: ['food'], collectionIds: ['root'], updatedAt: '2026-12-01T00:00:00.000Z' }),
      hubItem('2', { title: 'Résumé draft', tags: ['work'], collectionIds: ['child'], updatedAt: '2026-12-02T00:00:00.000Z' }),
      hubItem('3', { title: 'Trip', pinned: true, updatedAt: '2026-12-03T00:00:00.000Z' }),
      hubItem('4', { title: 'Old stuff', trashedAt: T0, updatedAt: '2026-12-04T00:00:00.000Z' }),
      hubItem('5', { title: 'Scan.pdf', type: 'file', archived: true, updatedAt: '2026-12-05T00:00:00.000Z' }),
    ]);
    replica.applyFeedPage({ entries: [feedEntry(10, 'collection', 'root'), feedEntry(11, 'collection', 'child')], nextSeq: 11, headSeq: 11 }, {
      collections: [
        { id: 'root', kind: 'notebook', name: 'Root', parentId: null, sort: 0, revision: 1, createdAt: T0, updatedAt: T0, trashedAt: null },
        { id: 'child', kind: 'collection', name: 'Child', parentId: 'root', sort: 0, revision: 1, createdAt: T0, updatedAt: T0, trashedAt: null },
      ],
    });
    replica.replaceDerived('1', { passages: [para('a', 'The quick brown fox jumps'), para('b', 'foxglove garden', 'heading')], links: [] });
    replica.replaceDerived('2', { passages: [para('a', 'A fox in the cafe'), para('b', 'fox fox fox fox')], links: [] });
    replica.replaceDerived('4', { passages: [para('a', 'fox in the attic')], links: [] });
  }

  it('ranks, prefix-matches, folds case and diacritics, and gives structured highlights (never markup)', () => {
    const { replica } = setup();
    library(replica);
    expect(replica.search('fox').results.map((r) => r.item.id)).toEqual(['2', '1']);
    expect(replica.search('FOX').results.map((r) => r.item.id)).toEqual(['2', '1']);
    expect(replica.search('foxg').results.map((r) => r.item.id)).toEqual(['1']);
    expect(replica.search('f').results.length).toBeGreaterThan(0);
    // Diacritics fold both ways: a title with an accent is found without it and the other way round.
    expect(replica.search('resume').results.map((r) => r.item.id)).toEqual(['2']);
    expect(replica.search('Résumé').results.map((r) => r.item.id)).toEqual(['2']);
    expect(replica.search('café').results.map((r) => r.item.id).sort()).toEqual(['1', '2']);
    expect(replica.search('"quick brown"').results.map((r) => r.item.id)).toEqual(['1']);
    const hit = replica.search('quick').results[0];
    expect(hit.snippet).toMatchObject({ blockId: 'a', text: 'The quick brown fox jumps' });
    expect(hit.snippet?.ranges).toEqual([{ start: 4, end: 9 }]);
    const titled = replica.search('cafe').results.find((r) => r.item.id === '1');
    expect(titled?.titleRanges).toEqual([{ start: 0, end: 4 }]);
    expect(JSON.stringify(replica.search('fox'))).not.toMatch(/[\u0002\u0003]/);
  });

  it('counts a title hit double and returns nothing for unsearchable or hostile text without an SQL error', () => {
    const { replica } = setup();
    withItems(replica, [hubItem('t', { title: 'zebra' }), hubItem('b', { title: 'other' })]);
    replica.replaceDerived('b', { passages: [para('p', 'zebra')], links: [] });
    expect(replica.search('zebra').results.map((r) => r.item.id)).toEqual(['t', 'b']);
    for (const q of ['', '   ', '"', '(', 'a OR', 'NEAR(', 'title:x', '*', '--', '\u0002\u0003']) expect(() => replica.search(q), q).not.toThrow();
    expect(replica.search('').results).toEqual([]);
    expect(() => replica.search('x'.repeat(300))).toThrow(expect.objectContaining({ code: 'invalid' }));
    expect(() => replica.search('a', { offset: 501 })).toThrow(expect.objectContaining({ code: 'invalid' }));
  });

  it('filters by type, tag, collection (with descendants), trash and archive, and pages', () => {
    const { replica } = setup();
    library(replica);
    expect(replica.search('fox', { trashed: 'any' }).results.map((r) => r.item.id).sort()).toEqual(['1', '2', '4']);
    expect(replica.search('fox', { trashed: true }).results.map((r) => r.item.id)).toEqual(['4']);
    expect(replica.search('fox', { tag: '#FOOD' }).results.map((r) => r.item.id)).toEqual(['1']);
    expect(replica.search('fox', { collectionId: 'root' }).results.map((r) => r.item.id)).toEqual(['1']);
    expect(replica.search('fox', { collectionId: 'root', includeDescendants: true }).results.map((r) => r.item.id).sort()).toEqual(['1', '2']);
    expect(replica.search('scan', { type: 'file' }).results.map((r) => r.item.id)).toEqual(['5']);
    expect(replica.search('scan', { archived: false }).results).toEqual([]);
    expect(replica.search('fox', { from: '2026-12-02T00:00:00.000Z' }).results.map((r) => r.item.id)).toEqual(['2']);
    const first = replica.search('fox', { limit: 1 });
    expect(first.nextOffset).toBe(1);
    expect(replica.search('fox', { limit: 1, offset: 1 })).toMatchObject({ nextOffset: null });
    expect(replica.listItems().map((i) => i.id)).toEqual(['3', '2', '1']);
    expect(replica.listItems({ trashed: true }).map((i) => i.id)).toEqual(['4']);
    expect(replica.listItems({ archived: 'any', type: 'file' }).map((i) => i.id)).toEqual(['5']);
    expect(replica.listItems({ pinned: true }).map((i) => i.id)).toEqual(['3']);
    expect(replica.listItems({ sort: 'title' }).map((i) => i.title)).toEqual(['Cafe notes', 'Résumé draft', 'Trip']);
    expect(replica.listItems({ collectionId: 'root', includeDescendants: true, sort: 'updated', direction: 'asc' }).map((i) => i.id)).toEqual(['1', '2']);
  });

  it('refuses a vault type in every query filter and follows a title edit and a trash at once', () => {
    const { replica } = setup();
    library(replica);
    expect(() => replica.listItems({ type: 'secure-note' as 'note' })).toThrow(expect.objectContaining({ code: 'vault-type' }));
    expect(() => replica.search('fox', { type: 'credential' as 'note' })).toThrow(expect.objectContaining({ code: 'vault-type' }));
    replica.editItem('3', { title: 'Journey to Lisbon' });
    expect(replica.search('journey').results.map((r) => r.item.id)).toEqual(['3']);
    expect(replica.search('trip').results).toEqual([]);
    replica.trashItem('1');
    expect(replica.search('quick').results).toEqual([]);
    expect(replica.search('quick', { trashed: 'any' }).results).toHaveLength(1);
    replica.restoreItem('1');
    expect(replica.search('quick').results).toHaveLength(1);
    expect(replica.db.prepare("INSERT INTO items_fts(items_fts) VALUES('integrity-check')").run()).toBeTruthy();
  });
});

describe('budget and least-recently-used eviction (PD-174)', () => {
  const MIB = 1024 * 1024;
  /** Marks a blob present without bytes (a 100 MiB blob is a metadata row here; the store delete is a no-op). */
  function present(replica: SaveSphereReplica, sha: string, lastAccess: number): void {
    replica.db.prepare("UPDATE blobs SET state = 'present', last_access_at = ? WHERE sha256 = ?").run(lastAccess, sha);
  }
  function seed(replica: SaveSphereReplica): { shas: Record<string, string> } {
    const mk = (n: number): { att: ReturnType<typeof hubAttachment>; bytes: Uint8Array } => {
      const bytes = bytesOf(n, n, n);
      return { att: hubAttachment(`att${n}`, `i${n}`, bytes, { size: 100 * MIB, createdAt: `2026-12-0${n}T00:00:00.000Z` }), bytes };
    };
    const made = [1, 2, 3, 4, 5].map(mk);
    replica.applyFeedPage(page([...made.map((m, i) => feedEntry(i + 1, 'item', `i${i + 1}`)), ...made.map((m, i) => feedEntry(i + 10, 'attachment', m.att.id))]), {
      items: [
        hubItem('i1'), hubItem('i2', { pinned: true }), hubItem('i3', { type: 'file' }), hubItem('i4', { type: 'file', trashedAt: T0 }), hubItem('i5'),
      ],
      attachments: made.map((m, i) => ({ ...m.att, role: i === 2 || i === 3 ? 'original' as const : 'attachment' as const })),
    });
    return { shas: Object.fromEntries(made.map((m, i) => [`i${i + 1}`, m.att.sha256])) };
  }

  it('evicts only unpinned attachments, least recently used first; pinned and live originals stay; metadata is untouched', () => {
    const { replica } = setup();
    const { shas } = seed(replica);
    // i1 plain (oldest use), i2 on a pinned item, i3 original of a live file, i4 original of a TRASHED file (evictable), i5 plain (newest use).
    present(replica, shas.i1, 10); present(replica, shas.i2, 5); present(replica, shas.i3, 6); present(replica, shas.i4, 20); present(replica, shas.i5, 30);
    const before = { counts: replica.counts(), titles: replica.listItems({ trashed: 'any', archived: 'any' }).map((i) => i.title) };
    replica.setBudget(256 * MIB + 8 * MIB);
    const plan = replica.enforceBudget();
    // 500 MiB present against ~264 MiB: evict in LRU order among the unpinned (i1 @10, i4 @20, i5 @30) until it fits, then stop.
    expect(plan.evict).toEqual([shas.i1, shas.i4, shas.i5]);
    expect(plan.overBudget).toBe(false);
    const states = Object.fromEntries((replica.db.prepare('SELECT sha256, state FROM blobs').all() as Array<{ sha256: string; state: string }>).map((r) => [r.sha256, r.state]));
    expect(states[shas.i2]).toBe('present');
    expect(states[shas.i3]).toBe('present');
    for (const k of ['i1', 'i4', 'i5']) expect(states[shas[k]]).toBe('absent');
    expect(replica.counts()).toEqual(before.counts);
    expect(replica.listItems({ trashed: 'any', archived: 'any' }).map((i) => i.title)).toEqual(before.titles);
    expect(replica.usage()).toMatchObject({ blobBytes: 200 * MIB, overBudget: false });
  });

  it('stops evicting as soon as usage fits', () => {
    const { replica } = setup();
    const { shas } = seed(replica);
    present(replica, shas.i1, 10); present(replica, shas.i4, 20); present(replica, shas.i5, 30); present(replica, shas.i2, 1);
    replica.setBudget(512 * MIB);
    expect(replica.enforceBudget().evict).toEqual([]);
    replica.setBudget(256 * MIB + 50 * MIB);
    expect(replica.enforceBudget().evict).toEqual([shas.i1]);
  });

  it('plans fetches pinned first then newest first, only what fits what is left, and skips live-item-less and trashed attachments', () => {
    const { replica } = setup();
    const { shas } = seed(replica);
    replica.setBudget(256 * MIB);
    const used = replica.usage().databaseBytes;
    expect(used).toBeLessThan(2 * MIB);
    // Room for two 100 MiB blobs: the pinned ones go first (i3 is the original of a live file, i2 sits on a pinned item), newest first among them.
    const plan = replica.planBlobFetches();
    expect(plan.fetch.map((f) => f.sha256)).toEqual([shas.i3, shas.i2]);
    expect(plan.fetch.every((f) => f.pinned)).toBe(true);
    expect(plan.skippedForBudget).toBe(2);
    // With room for three, the newest unpinned attachment follows; the trashed file's original is never fetched.
    replica.setBudget(400 * MIB);
    const roomy = replica.planBlobFetches();
    expect(roomy.fetch.map((f) => f.sha256)).toEqual([shas.i3, shas.i2, shas.i5]);
    expect(roomy.skippedForBudget).toBe(1);
    expect(roomy.fetch.map((f) => f.sha256)).not.toContain(shas.i4);
  });

  it('an access refreshes the LRU order and a blob is readable only while present', () => {
    const { replica, blobs } = setup();
    const bytes = bytesOf(4, 2);
    const att = hubAttachment('x', 'a', bytes);
    withItems(replica, [hubItem('a')]);
    replica.applyFeedPage({ entries: [feedEntry(9, 'attachment', 'x')], nextSeq: 9, headSeq: 9 }, { attachments: [att] });
    expect(replica.readBlob(att.sha256)).toBeNull();
    blobs.append(att.sha256, 0, bytes);
    blobs.commit(att.sha256, 2);
    replica.markBlobPresent(att.sha256);
    expect(sha256Of(replica.readBlob(att.sha256) as Uint8Array)).toBe(att.sha256);
    expect(replica.readBlob(att.sha256, 1, 1)).toEqual(bytesOf(2));
    expect(() => blobs.commit(att.sha256, 2)).toThrow();
  });

  it('rejects a budget outside the 256 MiB to 1 TiB bounds', () => {
    const { replica } = setup();
    expect(() => replica.setBudget(1024)).toThrow(expect.objectContaining({ code: 'invalid' }));
    expect(() => replica.setBudget(2 * 1024 ** 4)).toThrow(expect.objectContaining({ code: 'invalid' }));
    replica.setBudget(512 * MIB);
    expect(replica.state().budgetBytes).toBe(512 * MIB);
  });
});

describe('state and reset', () => {
  it('confirms only after enable, and a reset needs the pending edits gone or discarded', () => {
    const { replica } = setup();
    expect(() => replica.markConfirmed()).toThrow(expect.objectContaining({ code: 'not-enabled' }));
    replica.markEnabled();
    replica.markConfirmed(512 * 1024 * 1024);
    expect(replica.state()).toMatchObject({ enabled: true, confirmed: true, budgetBytes: 512 * 1024 * 1024 });
    withItems(replica, [hubItem('a')]);
    replica.editItem('a', { title: 'Unsynced' });
    expect(() => replica.reset()).toThrow(expect.objectContaining({ code: 'pending-changes' }));
    replica.reset({ discardPending: true });
    expect(replica.state()).toMatchObject({ enabled: false, confirmed: false, feedSeq: 0, budgetBytes: 512 * 1024 * 1024 });
    expect(replica.counts().items).toBe(0);
    expect(replica.search('Unsynced').results).toEqual([]);
  });
});
