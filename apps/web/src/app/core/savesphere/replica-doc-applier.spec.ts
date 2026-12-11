import * as Y from 'yjs';
import { describe, expect, it, vi } from 'vitest';
import { createNoteDoc, currentStrokeHash, extractFromDoc, findDuplicateBlockIds, isRecordStale, updateFromBase64, updateToBase64, writeRecord } from '@dude-devtools/savesphere-doc';
import { InkStore } from '@dude-devtools/savesphere-ink';
import type { PlacedStroke } from '@dude-devtools/savesphere-ink';
import type { SaveSphereLocalDoc } from '@dude-devtools/contracts';
import { DERIVED_LIMITS, REPLICA_SESSION_ORIGIN, ReplicaDocApplier, deriveFromDoc, refreshStaleDerived, type ReplicaDocIo } from './replica-doc-applier';

const ok = <T>(result: T) => Promise.resolve({ ok: true as const, result });
const SAVE = { itemId: 'n1', state: 'locally-saved' as const, outstanding: 1, conflict: false, error: null };

function paragraph(doc: Y.Doc, text: string, blockId: string): void {
  const fragment = doc.getXmlFragment('content');
  const p = new Y.XmlElement('paragraph');
  p.setAttribute('blockId', blockId);
  fragment.insert(fragment.length, [p]);
  const t = new Y.XmlText();
  p.insert(0, [t]);
  t.insert(0, text);
}

/** Every update a callback makes to a throwaway document. */
function updatesOf(edit: (doc: Y.Doc) => void, base?: Y.Doc): Uint8Array[] {
  const doc = base ?? createNoteDoc();
  const out: Uint8Array[] = [];
  const listener = (u: Uint8Array): void => void out.push(u);
  doc.on('update', listener);
  doc.transact(() => edit(doc));
  doc.off('update', listener);
  return out;
}

function makeIo(stored: SaveSphereLocalDoc | null) {
  const state = { stored };
  const appended: Array<{ itemId: string; update: string; derived?: { passages: unknown[]; links: unknown[] } }> = [];
  const io = {
    readDoc: vi.fn(() => ok(state.stored)),
    appendDocUpdate: vi.fn((params: { itemId: string; update: string; derived?: { passages: unknown[]; links: unknown[] } }) => { appended.push(params); return ok({ opId: `op${appended.length}`, duplicate: false, save: SAVE }); }),
    setDerived: vi.fn((_params: { itemId: string; derived: { passages: Array<{ text: string }>; links: unknown[] } }) => ok({ ok: true as const })),
    getItem: vi.fn(() => ok(null)),
    getSaveStates: vi.fn(() => ok([SAVE])),
    listStaleDerived: vi.fn(() => ok({ itemIds: [] as string[] })),
  };
  return { io: io as unknown as ReplicaDocIo & typeof io, state, appended };
}

const storedOf = (snapshot: Uint8Array | null, updates: Uint8Array[] = [], pending: Uint8Array[] = []): SaveSphereLocalDoc => ({
  itemId: 'n1', snapshot: snapshot === null ? null : updateToBase64(snapshot),
  updates: updates.map((u, i) => ({ seq: i + 1, update: updateToBase64(u) })), pending: pending.map((u, i) => ({ opId: `p${i}`, update: updateToBase64(u) })), baseSeq: 0, lastSeq: updates.length,
});

describe('ReplicaDocApplier', () => {
  it('builds the document from the opaque snapshot, numbered updates and pending edits, in order', async () => {
    const source = createNoteDoc();
    const snapshot = Y.encodeStateAsUpdate(source);
    const updates = updatesOf((d) => { paragraph(d, 'first', 'b1'); }, source);
    const more = updatesOf((d) => { paragraph(d, 'second', 'b2'); }, source);
    const { io } = makeIo(storedOf(snapshot, [...updates], [...more]));
    const applier = await ReplicaDocApplier.open(io, 'n1', { repair: false });
    expect(extractFromDoc(applier.doc).passages.map((p) => p.text)).toEqual(['first', 'second']);
    expect(applier.lastSeq).toBe(updates.length);
    expect(io.appendDocUpdate).not.toHaveBeenCalled();
    applier.dispose();
  });

  it('opens an empty document for a note the replica holds none for', async () => {
    const { io } = makeIo(null);
    const applier = await ReplicaDocApplier.open(io, 'n1', { repair: true });
    expect(extractFromDoc(applier.doc).passages).toEqual([]);
    expect(io.appendDocUpdate).not.toHaveBeenCalled();
  });

  it('appends a local transaction as opaque bytes with the derived passages and links', async () => {
    const { io, appended } = makeIo(null);
    const saved = vi.fn();
    const applier = await ReplicaDocApplier.open(io, 'n1', { repair: false, events: { remote: vi.fn(), saved, failed: vi.fn() } });
    applier.doc.transact(() => {
      paragraph(applier.doc, 'hello world', 'b1');
    }, 'host');
    await applier.idle();
    expect(appended).toHaveLength(1);
    const sent = appended[0]!;
    expect(sent.itemId).toBe('n1');
    const replay = createNoteDoc();
    Y.applyUpdate(replay, updateFromBase64(sent.update));
    expect(extractFromDoc(replay).passages[0]?.text).toBe('hello world');
    expect(sent.derived).toEqual({ passages: [{ blockId: 'b1', kind: 'paragraph', text: 'hello world' }], links: [] });
    expect(saved).toHaveBeenCalledWith(SAVE);
  });

  it('applies a session frame once, acknowledges a repeat as a duplicate and never echoes it back', async () => {
    const { io, appended } = makeIo(null);
    const remote = vi.fn();
    const applier = await ReplicaDocApplier.open(io, 'n1', { repair: false, events: { remote, saved: vi.fn(), failed: vi.fn() } });
    const [update] = updatesOf((d) => { paragraph(d, 'typed', 'b1'); });
    expect(await applier.applyFromSession(update!)).toEqual({ ok: true, duplicate: false });
    expect(await applier.applyFromSession(update!)).toEqual({ ok: true, duplicate: true });
    expect(appended).toHaveLength(1);
    expect(remote).not.toHaveBeenCalled();
    expect(REPLICA_SESSION_ORIGIN).toBeDefined();
  });

  it('refuses a transaction over the 256 KiB ceiling without sending it', async () => {
    const { io, appended } = makeIo(null);
    const applier = await ReplicaDocApplier.open(io, 'n1', { repair: false });
    const [huge] = updatesOf((d) => { paragraph(d, 'x'.repeat(300 * 1024), 'b1'); });
    expect(huge!.byteLength).toBeGreaterThan(256 * 1024);
    expect(await applier.applyFromSession(huge!)).toEqual({ ok: false, code: 'update-too-large' });
    expect(appended).toHaveLength(0);
  });

  it('reports a refused or failed append instead of storing silently', async () => {
    const { io } = makeIo(null);
    io.appendDocUpdate.mockImplementationOnce(() => Promise.resolve({ ok: false as const, error: { code: 'not-found', message: 'x' } }) as never);
    const applier = await ReplicaDocApplier.open(io, 'n1', { repair: false });
    const [update] = updatesOf((d) => { paragraph(d, 'a', 'b1'); });
    expect(await applier.applyFromSession(update!)).toEqual({ ok: false, code: 'unavailable' });
  });

  it('applies the Hub changes the Agent stored, relays them and replaces the derived data', async () => {
    const source = createNoteDoc();
    const first = updatesOf((d) => { paragraph(d, 'one', 'b1'); }, source);
    const { io, state } = makeIo(storedOf(null, [...first]));
    const remote = vi.fn();
    const applier = await ReplicaDocApplier.open(io, 'n1', { repair: false, events: { remote, saved: vi.fn(), failed: vi.fn() } });
    expect(await applier.syncRemote()).toBe(false);
    expect(io.setDerived).not.toHaveBeenCalled();

    const second = updatesOf((d) => { paragraph(d, 'two', 'b2'); }, source);
    state.stored = storedOf(null, [...first, ...second]);
    expect(await applier.syncRemote()).toBe(true);
    expect(remote).toHaveBeenCalledTimes(1);
    expect(io.appendDocUpdate).not.toHaveBeenCalled();
    expect(io.setDerived).toHaveBeenCalledTimes(1);
    expect(io.setDerived.mock.calls[0]![0].derived.passages.map((p) => p.text)).toEqual(['one', 'two']);
    expect(applier.lastSeq).toBe(2);
  });

  it('repairs duplicate block IDs when a note opens (PD-162) and appends the repair, but never for a trashed note', async () => {
    const source = createNoteDoc();
    const dup = updatesOf((d) => { paragraph(d, 'left', 'dup'); paragraph(d, 'right', 'dup'); }, source);
    const stored = storedOf(null, [Y.mergeUpdates([...dup])]);
    const repairing = makeIo(stored);
    const applier = await ReplicaDocApplier.open(repairing.io, 'n1', { repair: true });
    expect(findDuplicateBlockIds(applier.doc).size).toBe(0);
    expect(repairing.appended).toHaveLength(1);
    const ids = extractFromDoc(applier.doc).passages.map((p) => p.blockId);
    expect(new Set(ids).size).toBe(2);

    const trashed = makeIo(stored);
    const untouched = await ReplicaDocApplier.open(trashed.io, 'n1', { repair: false });
    expect(findDuplicateBlockIds(untouched.doc).size).toBe(1);
    expect(trashed.appended).toHaveLength(0);
  });

  it('keeps the derived data inside what the Agent accepts', () => {
    const doc = createNoteDoc();
    paragraph(doc, 'y'.repeat(DERIVED_LIMITS.passageChars + 10), 'long');
    paragraph(doc, 'ok', 'bad id with spaces');
    paragraph(doc, 'fine', 'b3');
    const derived = deriveFromDoc(doc);
    expect(derived.passages.map((p) => p.blockId)).toEqual(['long', 'b3']);
    expect(derived.passages[0]!.text).toHaveLength(DERIVED_LIMITS.passageChars);
  });

  it('derives an `ink` passage from a recognition record with the block anchor, and a stale record still indexes (Milestone 973)', () => {
    const stroke = (id: string): PlacedStroke => ({ id, tool: 'pen', brush: 'pressure-pen', size: 2.4, color: 'auto', startTime: 1, points: Array.from({ length: 6 }, (_, i) => ({ x: i * 5, y: i * 3, t: i * 8, pressure: 0.5, tilt: 0.7, orientation: 3.9 })) });
    const doc = createNoteDoc();
    paragraph(doc, 'plain text', 'p1');
    const el = new Y.XmlElement('inkBlock');
    el.setAttribute('blockId', 'ink1');
    const fragment = doc.getXmlFragment('content');
    fragment.insert(fragment.length, [el]);
    const store = new InkStore(doc, { container: 'ink:ink1' });
    store.add(stroke('s1'));
    expect(writeRecord(doc, 'ink1', {
      lines: [{ text: 'quokka itinerary', strokeIds: ['s1'] }], engine: 'test', engineVersion: '1', language: 'en',
      strokeHash: currentStrokeHash(doc, 'ink1'), recognizedAt: 1, source: 'device',
    })).toBe('written');
    expect(deriveFromDoc(doc).passages).toEqual([
      { blockId: 'p1', kind: 'paragraph', text: 'plain text' },
      { blockId: 'ink1', kind: 'ink', text: 'quokka itinerary' },
    ]);
    // the strokes change after recognition: the record is stale, and (as on the Hub) stale text still beats none
    store.add(stroke('s2'));
    expect(isRecordStale(doc, 'ink1')).toBe(true);
    expect(deriveFromDoc(doc).passages.filter((p) => p.kind === 'ink')).toEqual([{ blockId: 'ink1', kind: 'ink', text: 'quokka itinerary' }]);
  });

  it('refreshes every stale note without an editor, one failure not stopping the rest', async () => {
    const source = createNoteDoc();
    const first = updatesOf((d) => { paragraph(d, 'stale', 'b1'); }, source);
    const { io } = makeIo(storedOf(null, [...first]));
    io.listStaleDerived.mockReturnValue(ok({ itemIds: ['bad', 'n1'] }) as never);
    io.readDoc.mockImplementation(((p: { itemId: string }) => (p.itemId === 'bad' ? Promise.resolve({ ok: false, error: { code: 'not-found', message: '' } }) : ok(storedOf(null, [...first])))) as never);
    expect(await refreshStaleDerived(io)).toBe(1);
    expect(io.setDerived).toHaveBeenCalledTimes(1);
    expect(io.appendDocUpdate).not.toHaveBeenCalled();
  });
});
