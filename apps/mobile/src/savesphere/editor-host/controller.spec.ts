import { describe, expect, it, vi } from 'vitest';
import {
  BRIDGE_PROTOCOL_VERSION, BRIDGE_STATE_CEILING_BYTES, BRIDGE_UPDATE_CEILING_BYTES, base64ToBytes, bytesToBase64, encodeToNative, parseToEditor, type ToEditorMessage, type ToNativeMessage,
} from '@dude-devtools/savesphere/bridge/index';
import type { ReplicaChange, ReplicaItem } from '../types';
import { ReplicaError } from '../types';
import type { MaterializedDoc } from '../types';
import { fallbackNote } from './access';
import { EDITOR_UNAVAILABLE_NOTICE, createEditorHostController, type EditorHostReplica } from './controller';

const T0 = '2026-12-06T10:00:00.000Z';
const bytes = (...v: number[]): Uint8Array => Uint8Array.from(v);
const item = (overrides: Partial<ReplicaItem> = {}): ReplicaItem => ({
  id: 'note-1', type: 'note', title: 'Note', pinned: false, archived: false, needsReview: false, trashedAt: null, purgeEligible: false, revision: 1, createdAt: T0, updatedAt: T0,
  collectionIds: [], tags: [], deletedEdit: false, conflictOf: null, createdByDevice: null, syncState: 'synced', ...overrides,
});

interface FakeState {
  item: ReplicaItem | null;
  doc: MaterializedDoc | null;
  saveState: 'locally-saved' | 'pending-upload' | 'saved-to-hub' | 'failed';
  appendError: Error | null;
}

/** A replica with just the document and save-state behaviour the controller depends on. */
function fakeReplica(initial: Partial<FakeState> = {}) {
  const state: FakeState = { item: item(), doc: { itemId: 'note-1', docId: 'note-body:note-1', kind: 'note-body', snapshot: null, updates: [], pending: [], baseSeq: 0, lastSeq: 0 }, saveState: 'saved-to-hub', appendError: null, ...initial };
  const listeners = new Set<(change: ReplicaChange) => void>();
  const appended: Array<{ bytes: Uint8Array; derived: unknown }> = [];
  const derivedCalls: unknown[] = [];
  let n = 0;
  const replica: EditorHostReplica = {
    getItem: async () => state.item,
    materializeDoc: async () => (state.doc === null ? null : { ...state.doc, updates: [...state.doc.updates], pending: [...state.doc.pending] }),
    async appendLocalUpdate(_itemId, b, options) {
      if (state.appendError !== null) throw state.appendError;
      const opId = `op-${++n}`;
      appended.push({ bytes: b, derived: options?.derived });
      state.doc = { ...state.doc!, pending: [...state.doc!.pending, { opId, bytes: b }] };
      state.saveState = 'locally-saved';
      emit({ kind: 'doc', itemId: 'note-1' });
      return { opId, localId: n, duplicate: false };
    },
    async replaceDerived(_itemId, derived) { derivedCalls.push(derived); },
    async itemSaveStates() { return [{ itemId: 'note-1', state: state.saveState, outstanding: 0, conflict: false, error: null }]; },
    onChange(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
  const emit = (change: ReplicaChange): void => { for (const l of listeners) l(change); };
  return { replica, state, emit, appended, derivedCalls, listeners };
}

const flush = async (): Promise<void> => { for (let i = 0; i < 20; i++) await Promise.resolve(); await new Promise(resolve => setTimeout(resolve, 0)); };

function harness(initial: Partial<FakeState> = {}, extra: { openItem?: (id: string, block?: string) => void; openAttachment?: (id: string) => Promise<{ ok: true; url: string } | { ok: false; reason: string }>; snapshotTimeoutMs?: number } = {}) {
  const fake = fakeReplica(initial);
  const posted: ToEditorMessage[] = [];
  const controller = createEditorHostController({
    replica: fake.replica, itemId: 'note-1', now: () => new Date(T0), post: frame => {
      const parsed = parseToEditor(frame);
      if (!parsed.ok) throw new Error(`the controller posted an invalid frame: ${parsed.detail}`);
      posted.push(parsed.message);
    }, ...extra,
  });
  const toNative = async (message: ToNativeMessage): Promise<void> => {
    const encoded = encodeToNative(message);
    if (!encoded.ok) throw new Error(encoded.detail);
    await controller.receive(encoded.frame);
  };
  const ready = (): Promise<void> => toNative({ type: 'ready', protocol: BRIDGE_PROTOCOL_VERSION });
  const types = (): string[] => posted.map(m => m.type);
  const ofType = <T extends ToEditorMessage['type']>(type: T): Array<Extract<ToEditorMessage, { type: T }>> => posted.filter((m): m is Extract<ToEditorMessage, { type: T }> => m.type === type);
  return { ...fake, controller, posted, toNative, ready, types, ofType };
}

const passage = { blockId: 'b1', fieldKind: 'paragraph' as const, text: 'Hello' };

describe('init', () => {
  it('sends the Hub snapshot as the state and the numbered log then the unsent local updates, in order, as batches', async () => {
    const h = harness({ doc: { itemId: 'note-1', snapshot: bytes(9, 9, 9), updates: [{ seq: 4, bytes: bytes(1) }, { seq: 5, bytes: bytes(2, 2) }], pending: [{ opId: 'p1', bytes: bytes(3) }, { opId: 'p2', bytes: bytes(4) }], baseSeq: 3, lastSeq: 5 } });
    await h.ready();
    expect(h.types()).toEqual(['init', 'remote-updates', 'save-state']);
    expect(h.posted[0]).toEqual({ type: 'init', itemId: 'note-1', readOnly: false, stateBase64: bytesToBase64(bytes(9, 9, 9)) });
    const batch = h.ofType('remote-updates')[0]!;
    expect(batch.updates.map(u => Array.from(base64ToBytes(u)))).toEqual([[1], [2, 2], [3], [4]]);
    expect(h.controller.status()).toMatchObject({ phase: 'open', editable: true, readOnlyReason: null, saveState: 'saved-to-hub' });
  });

  it('opens a brand new local note (no document row yet) as an empty editable editor', async () => {
    const h = harness({ doc: null, item: item({ syncState: 'pending' }) });
    await h.ready();
    expect(h.posted[0]).toEqual({ type: 'init', itemId: 'note-1', readOnly: false, stateBase64: '' });
    expect(h.types()).toEqual(['init', 'save-state']);
  });

  it('splits a long log into batches that fit one frame (1 MiB of updates each) and keeps their order', async () => {
    const big = (fill: number): Uint8Array => new Uint8Array(BRIDGE_UPDATE_CEILING_BYTES).fill(fill);
    const updates = [1, 2, 3, 4, 5, 6].map(fill => ({ seq: fill, bytes: big(fill) }));
    const h = harness({ doc: { itemId: 'note-1', snapshot: null, updates, pending: [], baseSeq: 0, lastSeq: 6 } });
    await h.ready();
    const batches = h.ofType('remote-updates');
    expect(batches.map(b => b.updates.length)).toEqual([4, 2]);
    expect(batches.flatMap(b => b.updates.map(u => base64ToBytes(u)[0]))).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('opens a trashed note read-only, and the editor is told so', async () => {
    const h = harness({ item: item({ trashedAt: T0 }) });
    await h.ready();
    expect(h.posted[0]).toMatchObject({ type: 'init', readOnly: true });
    expect(h.controller.status()).toMatchObject({ phase: 'open', editable: false, readOnlyReason: 'trashed' });
  });

  it('is unavailable (the read-only text is shown) for a note whose text has not reached the device, a file, a missing item and an over-ceiling snapshot', async () => {
    const cases: Array<[Partial<FakeState>, string]> = [
      [{ doc: null }, 'text-not-downloaded'],
      [{ item: item({ type: 'file' }) }, 'not-a-note'],
      [{ item: null }, 'not-on-device'],
      [{ doc: { itemId: 'note-1', snapshot: new Uint8Array(BRIDGE_STATE_CEILING_BYTES + 1), updates: [], pending: [], baseSeq: 1, lastSeq: 1 } }, 'too-large'],
    ];
    for (const [initial, reason] of cases) {
      const h = harness(initial);
      await h.ready();
      expect(h.posted).toEqual([]);
      expect(h.controller.status()).toMatchObject({ phase: 'unavailable', editable: false, unavailable: reason });
    }
  });

  it('reopens from the replica when the page reloads and says ready again', async () => {
    const h = harness();
    await h.ready();
    await h.ready();
    expect(h.types().filter(t => t === 'init')).toHaveLength(2);
  });

  it('refuses a page that speaks another protocol version', async () => {
    const h = harness();
    // A page built for protocol 3, a version-1 page (the bundle of an older build), and a version-2 frame that claims another protocol.
    await h.controller.receive(JSON.stringify({ v: 3, type: 'ready', protocol: 3 }));
    expect(h.controller.status()).toMatchObject({ phase: 'unavailable', unavailable: 'unsupported-version' });
    const g = harness();
    await g.controller.receive(JSON.stringify({ v: 1, type: 'ready', protocol: 1 }));
    expect(g.controller.status()).toMatchObject({ phase: 'unavailable', unavailable: 'unsupported-version' });
    const f = harness();
    await f.controller.receive(JSON.stringify({ v: BRIDGE_PROTOCOL_VERSION, type: 'ready', protocol: 7 }));
    expect(f.controller.status()).toMatchObject({ phase: 'unavailable', unavailable: 'unsupported-version' });
    expect(BRIDGE_PROTOCOL_VERSION).toBe(2);
  });
});

describe('local updates', () => {
  it('stores an update with its derived passages and links, then acks and reports locally saved', async () => {
    const h = harness();
    await h.ready();
    await h.toNative({ type: 'update', seq: 1, updateBase64: bytesToBase64(bytes(7, 7)), passages: [passage], links: [{ blockId: 'b1', targetItemId: 'note-2', label: 'Two' }] });
    expect(h.appended).toEqual([{ bytes: bytes(7, 7), derived: { passages: [{ blockId: 'b1', kind: 'paragraph', text: 'Hello' }], links: [{ blockId: 'b1', targetItemId: 'note-2', label: 'Two' }] } }]);
    expect(h.posted.slice(-2)).toEqual([{ type: 'ack', seq: 1 }, { type: 'save-state', state: 'locally-saved' }]);
    expect(h.controller.status()).toMatchObject({ saveState: 'locally-saved', lastSavedAt: T0, banner: null });
  });

  it('stores updates in the order the editor sent them, even when frames arrive back to back', async () => {
    const h = harness();
    await h.ready();
    await Promise.all([1, 2, 3].map(seq => h.toNative({ type: 'update', seq, updateBase64: bytesToBase64(bytes(seq)), passages: [], links: [] })));
    expect(h.appended.map(a => Array.from(a.bytes))).toEqual([[1], [2], [3]]);
    expect(h.ofType('ack').map(a => a.seq)).toEqual([1, 2, 3]);
  });

  it('follows the save state as sync progresses', async () => {
    const h = harness();
    await h.ready();
    await h.toNative({ type: 'update', seq: 1, updateBase64: bytesToBase64(bytes(1)), passages: [], links: [] });
    h.state.saveState = 'saved-to-hub';
    h.emit({ kind: 'outbox' });
    await flush();
    expect(h.ofType('save-state').map(s => s.state)).toEqual(['saved-to-hub', 'locally-saved', 'saved-to-hub']);
  });

  it('refuses an update from a read-only note: nothing is stored, the editor is told, a banner explains', async () => {
    const h = harness({ item: item({ trashedAt: T0 }) });
    await h.ready();
    await h.toNative({ type: 'update', seq: 1, updateBase64: bytesToBase64(bytes(1)), passages: [], links: [] });
    expect(h.appended).toEqual([]);
    expect(h.ofType('set-read-only')).toEqual([{ type: 'set-read-only', readOnly: true }]);
    expect(h.controller.status().banner).toMatchObject({ code: 'read-only', blocking: false });
  });

  it('turns the editor read-only when the note is trashed while open, and writable again when restored', async () => {
    const h = harness();
    await h.ready();
    h.state.item = item({ trashedAt: T0 });
    h.emit({ kind: 'items', itemIds: ['note-1'] });
    await flush();
    h.state.item = item();
    h.emit({ kind: 'items', itemIds: ['note-1'] });
    await flush();
    expect(h.ofType('set-read-only').map(m => m.readOnly)).toEqual([true, false]);
  });

  it('refuses a frame over the update ceiling: not stored, blocked with the update-too-large banner and a failed save state', async () => {
    const h = harness();
    await h.ready();
    const oversized = JSON.stringify({ v: BRIDGE_PROTOCOL_VERSION, type: 'update', seq: 1, updateBase64: bytesToBase64(new Uint8Array(BRIDGE_UPDATE_CEILING_BYTES + 1)), passages: [], links: [] });
    await h.controller.receive(oversized);
    expect(h.appended).toEqual([]);
    expect(h.controller.status()).toMatchObject({ editable: false, saveState: 'failed', banner: { code: 'update-too-large', blocking: true } });
    expect(h.posted.slice(-2)).toEqual([{ type: 'set-read-only', readOnly: true }, { type: 'save-state', state: 'failed' }]);
    // Later updates are ignored while blocked.
    await h.toNative({ type: 'update', seq: 2, updateBase64: bytesToBase64(bytes(1)), passages: [], links: [] });
    expect(h.appended).toEqual([]);
  });

  it('refuses a snapshot over the state ceiling with the doc-too-large banner', async () => {
    const h = harness();
    await h.ready();
    await h.controller.receive(JSON.stringify({ v: BRIDGE_PROTOCOL_VERSION, type: 'snapshot', stateBase64: bytesToBase64(new Uint8Array(BRIDGE_STATE_CEILING_BYTES + 1)), passages: [], links: [] }));
    expect(h.controller.status().banner).toMatchObject({ code: 'doc-too-large', blocking: true });
  });

  it('blocks on the editor\'s own refusals and on a replica that rejects the update, and a discard reloads the stored note', async () => {
    const h = harness();
    await h.ready();
    await h.toNative({ type: 'error', code: 'doc-too-large', message: 'x' });
    expect(h.controller.status()).toMatchObject({ editable: false, saveState: 'failed', banner: { code: 'doc-too-large', blocking: true } });
    await h.controller.discard();
    expect(h.controller.status()).toMatchObject({ editable: true, banner: null });
    expect(h.types().filter(t => t === 'init')).toHaveLength(2);
    expect(h.ofType('init').at(-1)).toMatchObject({ readOnly: false });

    h.state.appendError = new ReplicaError('update-too-large', 'too big');
    await h.toNative({ type: 'update', seq: 1, updateBase64: bytesToBase64(bytes(1)), passages: [], links: [] });
    expect(h.controller.status().banner).toMatchObject({ code: 'update-too-large', blocking: true });
    await h.controller.discard();
    h.state.appendError = new Error('disk full');
    await h.toNative({ type: 'update', seq: 2, updateBase64: bytesToBase64(bytes(1)), passages: [], links: [] });
    expect(h.controller.status().banner).toMatchObject({ code: 'save-failed', blocking: true });
  });

  it('falls back to the read-only text when the editor cannot open the note', async () => {
    const h = harness();
    await h.ready();
    await h.toNative({ type: 'error', code: 'init-failed', message: 'bad state' });
    expect(h.controller.status()).toMatchObject({ phase: 'unavailable', unavailable: 'init-failed' });
    const g = harness();
    await g.ready();
    g.controller.webViewFailed('render-process-gone');
    expect(g.controller.status()).toMatchObject({ phase: 'unavailable', unavailable: 'render-process-gone' });
  });
});

describe('remote changes', () => {
  const docWith = (updates: Array<{ seq: number; bytes: Uint8Array }>, extra: Partial<MaterializedDoc> = {}): MaterializedDoc => ({
    itemId: 'note-1', docId: 'note-body:note-1', kind: 'note-body', snapshot: null, updates, pending: [], baseSeq: 0, lastSeq: updates.at(-1)?.seq ?? 0, ...extra,
  });

  it('sends only the updates the editor has not seen, in order, once', async () => {
    const h = harness({ doc: docWith([{ seq: 1, bytes: bytes(1) }]) });
    await h.ready();
    h.state.doc = docWith([{ seq: 1, bytes: bytes(1) }, { seq: 2, bytes: bytes(2) }, { seq: 3, bytes: bytes(3) }]);
    h.emit({ kind: 'doc', itemId: 'note-1' });
    await flush();
    h.emit({ kind: 'doc', itemId: 'note-1' });
    await flush();
    const batches = h.ofType('remote-updates');
    expect(batches).toHaveLength(2);
    expect(batches[1]!.updates.map(u => Array.from(base64ToBytes(u)))).toEqual([[2], [3]]);
  });

  it('ignores the doc events of other notes', async () => {
    const h = harness();
    await h.ready();
    h.state.doc = docWith([{ seq: 1, bytes: bytes(1) }]);
    h.emit({ kind: 'doc', itemId: 'other' });
    await flush();
    expect(h.ofType('remote-updates')).toEqual([]);
  });

  it('ignores the doc events of the same item\'s other documents (a canvas or an annotation layer) and takes the note body\'s by its doc id', async () => {
    const h = harness();
    await h.ready();
    h.state.doc = docWith([{ seq: 1, bytes: bytes(1) }]);
    h.emit({ kind: 'doc', itemId: 'note-1', docId: 'canvas:note-1' });
    h.emit({ kind: 'doc', itemId: 'note-1', docId: `pdf-annotations:att1:${'a'.repeat(64)}` });
    await flush();
    expect(h.ofType('remote-updates')).toEqual([]);
    h.emit({ kind: 'doc', itemId: 'note-1', docId: 'note-body:note-1' });
    await flush();
    expect(h.ofType('remote-updates')).toHaveLength(1);
  });

  it('never echoes the editor\'s own update back, neither as unsent nor as the numbered copy the Hub returns', async () => {
    const h = harness();
    await h.ready();
    await h.toNative({ type: 'update', seq: 1, updateBase64: bytesToBase64(bytes(5, 5)), passages: [], links: [] });
    await flush();
    expect(h.ofType('remote-updates')).toEqual([]);
    // The Hub accepted it: it leaves the unsent list and returns numbered, with someone else's update after it.
    h.state.doc = { ...h.state.doc!, pending: [], updates: [{ seq: 1, bytes: bytes(5, 5) }, { seq: 2, bytes: bytes(6) }], lastSeq: 2 };
    h.emit({ kind: 'doc', itemId: 'note-1' });
    await flush();
    const batches = h.ofType('remote-updates');
    expect(batches).toHaveLength(1);
    expect(batches[0]!.updates.map(u => Array.from(base64ToBytes(u)))).toEqual([[6]]);
  });

  it('merges a rebase snapshot first when the editor was behind the new base, then the updates after it', async () => {
    const h = harness({ doc: docWith([{ seq: 1, bytes: bytes(1) }]) });
    await h.ready();
    h.state.doc = docWith([{ seq: 11, bytes: bytes(11) }], { snapshot: bytes(10, 10), baseSeq: 10, lastSeq: 11 });
    h.emit({ kind: 'doc', itemId: 'note-1' });
    await flush();
    const after = h.posted.filter(m => m.type === 'remote-state' || m.type === 'remote-updates').slice(1);
    expect(after.map(m => m.type)).toEqual(['remote-state', 'remote-updates']);
    expect(after[0]).toEqual({ type: 'remote-state', stateBase64: bytesToBase64(bytes(10, 10)) });
    // A rebase the editor already passed sends no snapshot.
    h.state.doc = docWith([{ seq: 12, bytes: bytes(12) }], { snapshot: bytes(11, 11), baseSeq: 11, lastSeq: 12 });
    h.emit({ kind: 'doc', itemId: 'note-1' });
    await flush();
    expect(h.ofType('remote-state')).toHaveLength(1);
  });

  it('sends unsent local updates that appeared from elsewhere (never ones the editor made)', async () => {
    const h = harness();
    await h.ready();
    h.state.doc = { ...h.state.doc!, pending: [{ opId: 'external', bytes: bytes(8) }] };
    h.emit({ kind: 'doc', itemId: 'note-1' });
    await flush();
    expect(h.ofType('remote-updates')[0]!.updates.map(u => Array.from(base64ToBytes(u)))).toEqual([[8]]);
  });
});

describe('derived data', () => {
  it('feeds replaceDerived from the derived and snapshot frames, so the stale mark clears after remote updates', async () => {
    const h = harness();
    await h.ready();
    await h.toNative({ type: 'derived', passages: [passage], links: [{ blockId: 'b1', targetItemId: 'note-2' }] });
    expect(h.derivedCalls).toEqual([{ passages: [{ blockId: 'b1', kind: 'paragraph', text: 'Hello' }], links: [{ blockId: 'b1', targetItemId: 'note-2' }] }]);
    await h.toNative({ type: 'snapshot', stateBase64: bytesToBase64(bytes(1)), passages: [], links: [] });
    expect(h.derivedCalls).toHaveLength(2);
  });

  it('requestSnapshot asks the editor and resolves when the snapshot arrives, or false after the timeout', async () => {
    const h = harness();
    await h.ready();
    const answered = h.controller.requestSnapshot();
    expect(h.types().at(-1)).toBe('request-snapshot');
    await h.toNative({ type: 'snapshot', stateBase64: bytesToBase64(bytes(1)), passages: [], links: [] });
    await expect(answered).resolves.toBe(true);

    const slow = harness({}, { snapshotTimeoutMs: 5 });
    await slow.ready();
    await expect(slow.controller.requestSnapshot()).resolves.toBe(false);
  });
});

describe('links and attachments', () => {
  it('opens a wikilink in native after the editor flushed, never inside the WebView', async () => {
    const openItem = vi.fn();
    const h = harness({}, { openItem });
    await h.ready();
    const navigated = h.toNative({ type: 'open-link', targetItemId: 'note-2', targetBlockId: 'b9' });
    await flush();
    expect(h.types().at(-1)).toBe('request-snapshot');
    expect(openItem).not.toHaveBeenCalled();
    await h.toNative({ type: 'snapshot', stateBase64: bytesToBase64(bytes(1)), passages: [], links: [] });
    await navigated;
    expect(openItem).toHaveBeenCalledWith('note-2', 'b9');
  });

  it('answers an attachment request through the opener: a url on success, a reason on refusal', async () => {
    const openAttachment = vi.fn(async (id: string) => (id === 'att-1' ? { ok: true as const, url: 'file:///data/blob' } : { ok: false as const, reason: 'Not downloaded.' }));
    const h = harness({}, { openAttachment });
    await h.ready();
    await h.toNative({ type: 'request-attachment', requestId: 'r1', attachmentId: 'att-1' });
    await h.toNative({ type: 'request-attachment', requestId: 'r2', attachmentId: 'att-2' });
    expect(h.ofType('attachment-result')).toEqual([
      { type: 'attachment-result', requestId: 'r1', ok: true, url: 'file:///data/blob' },
      { type: 'attachment-result', requestId: 'r2', ok: false, reason: 'Not downloaded.' },
    ]);
    const bare = harness();
    await bare.ready();
    await bare.toNative({ type: 'request-attachment', requestId: 'r3', attachmentId: 'att-1' });
    expect(bare.ofType('attachment-result')[0]).toMatchObject({ ok: false });
  });

  it('a slow attachment fetch does not hold back the next update', async () => {
    let release!: () => void;
    const openAttachment = (): Promise<{ ok: true; url: string }> => new Promise(resolve => { release = () => resolve({ ok: true, url: 'file:///x' }); });
    const h = harness({}, { openAttachment });
    await h.ready();
    const pending = h.toNative({ type: 'request-attachment', requestId: 'r1', attachmentId: 'a' });
    await h.toNative({ type: 'update', seq: 1, updateBase64: bytesToBase64(bytes(1)), passages: [], links: [] });
    expect(h.appended).toHaveLength(1);
    release();
    await pending;
    expect(h.ofType('attachment-result')).toHaveLength(1);
  });
});

describe('lifecycle', () => {
  it('does nothing after dispose and unsubscribes from the replica', async () => {
    const h = harness();
    await h.ready();
    const count = h.posted.length;
    h.controller.dispose();
    expect(h.listeners.size).toBe(0);
    await h.toNative({ type: 'update', seq: 1, updateBase64: bytesToBase64(bytes(1)), passages: [], links: [] });
    expect(h.appended).toEqual([]);
    expect(h.posted).toHaveLength(count);
  });

  it('notifies subscribers of status changes', async () => {
    const h = harness();
    const seen: string[] = [];
    h.controller.subscribe(status => seen.push(status.phase));
    await h.ready();
    expect(seen).toContain('open');
  });
});

describe('update-required (editor schema version 2, PD-223)', () => {
  it('falls back to the read-only text with "Update DUDE to edit this note." and tells the editor to stay read-only', async () => {
    const h = harness();
    await h.ready();
    expect(h.controller.status()).toMatchObject({ phase: 'open', editable: true });
    await h.toNative({ type: 'update-required', documentVersion: 3, supportedVersion: 2 });
    expect(h.controller.status()).toMatchObject({ phase: 'unavailable', editable: false, readOnlyReason: 'update-required', unavailable: 'update-required' });
    expect(h.posted.at(-1)).toEqual({ type: 'set-read-only', readOnly: true });
    expect(fallbackNote(h.controller.status().unavailable, EDITOR_UNAVAILABLE_NOTICE)).toBe('Update DUDE to edit this note.');
    // Nothing the editor says afterwards is stored, and sync does not hand it more.
    const before = h.appended.length;
    await h.toNative({ type: 'update', seq: 1, updateBase64: bytesToBase64(bytes(1)), passages: [], links: [] });
    expect(h.appended.length).toBe(before);
  });

  it('opens again (and asks again) when the page reloads', async () => {
    const h = harness();
    await h.ready();
    await h.toNative({ type: 'update-required', documentVersion: 3, supportedVersion: 2 });
    await h.ready();
    expect(h.controller.status()).toMatchObject({ phase: 'open', editable: true, unavailable: null });
  });

  it('ignores an update-required that arrives before the editor was opened, and accepts the ink messages without effect', async () => {
    const h = harness();
    await h.toNative({ type: 'update-required', documentVersion: 3, supportedVersion: 2 });
    expect(h.controller.status().phase).toBe('waiting');
    await h.ready();
    const posted = h.posted.length;
    await h.toNative({ type: 'ink-rect', blockId: 'b1', visible: true, x: 0, y: 0, width: 300, height: 200, scale: 2 });
    await h.toNative({ type: 'ink-ack', blockId: 'b1', strokeId: 's1' });
    await h.toNative({ type: 'ink-cancel', blockId: 'b1', strokeId: 's1', reason: 'limit' });
    expect(h.posted.length).toBe(posted);
    expect(h.controller.status()).toMatchObject({ phase: 'open', editable: true, banner: null });
  });
});
