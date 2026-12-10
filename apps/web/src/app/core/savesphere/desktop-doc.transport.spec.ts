import * as Y from 'yjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createNoteDoc, extractFromDoc, findDuplicateBlockIds, updateFromBase64, updateToBase64 } from '@dude-devtools/savesphere-doc';
import { fakeSaveSphereBridge, type FakeSaveSphereBridge } from '../platform/testing/fake-savesphere-bridge';
import { createDesktopDocTransport } from './desktop-doc.transport';
import { SaveSphereDocSession } from './doc-session';
import { saveStatusFromReplica } from './savesphere-replica-map';

function paragraph(doc: Y.Doc, text: string, blockId: string): void {
  doc.transact(() => {
    const fragment = doc.getXmlFragment('content');
    const p = new Y.XmlElement('paragraph');
    p.setAttribute('blockId', blockId);
    fragment.insert(fragment.length, [p]);
    const t = new Y.XmlText();
    p.insert(0, [t]);
    t.insert(0, text);
  });
}

const updateOf = (build: (doc: Y.Doc) => void): Uint8Array => {
  const doc = createNoteDoc();
  let out: Uint8Array = new Uint8Array();
  doc.on('update', (u: Uint8Array) => { out = out.byteLength === 0 ? u : Y.mergeUpdates([out, u]); });
  build(doc);
  return out;
};

const sessions: SaveSphereDocSession[] = [];
function open(bridge: FakeSaveSphereBridge | undefined, itemId = 'n1') {
  const doc = createNoteDoc();
  const session = new SaveSphereDocSession({ itemId, doc, transport: createDesktopDocTransport({ bridge: () => bridge }), flushDelayMs: 2 });
  sessions.push(session);
  return { doc, session };
}
const texts = (doc: Y.Doc): string[] => extractFromDoc(doc).passages.map((p) => p.text);
const appends = (bridge: FakeSaveSphereBridge) => bridge.calls.filter((c) => c.method === 'appendDocUpdate').map((c) => c.params as { itemId: string; update: string; derived?: { passages: unknown[] } });

afterEach(() => {
  for (const session of sessions.splice(0)) session.destroy();
});

describe('desktop document link (the replica as the editor session\'s Hub)', () => {
  it('goes live offline with the replica\'s content, so the editor can be built', async () => {
    const bridge = fakeSaveSphereBridge();
    bridge.seedItem({ id: 'n1' });
    await bridge.appendDocUpdate({ itemId: 'n1', update: updateToBase64(updateOf((d) => paragraph(d, 'from the replica', 'b1'))) });
    const { doc, session } = open(bridge);
    await vi.waitFor(() => expect(session.synced()).toBe(true));
    expect(session.connection()).toBe('live');
    expect(session.writable()).toBe(true);
    expect(texts(doc)).toEqual(['from the replica']);
  });

  it('writes an edit to the replica as opaque bytes with derived data and shows locally saved, then saved to Hub once the Agent settles', async () => {
    const bridge = fakeSaveSphereBridge();
    bridge.seedItem({ id: 'n1' });
    const { doc, session } = open(bridge);
    await vi.waitFor(() => expect(session.synced()).toBe(true));
    paragraph(doc, 'typed offline', 'b1');
    await vi.waitFor(() => expect(appends(bridge)).toHaveLength(1));
    const sent = appends(bridge)[0]!;
    const replay = createNoteDoc();
    Y.applyUpdate(replay, updateFromBase64(sent.update));
    expect(texts(replay)).toEqual(['typed offline']);
    expect(sent.derived?.passages).toEqual([{ blockId: 'b1', kind: 'paragraph', text: 'typed offline' }]);
    await vi.waitFor(() => expect(session.saveStatus()).toEqual({ state: 'locally-saved', outstanding: 1 }));
    expect(session.lastAckedSeq()).not.toBeNull();

    bridge.settle();
    bridge.emitChanged({ source: 'sync', outbox: true });
    await vi.waitFor(() => expect(session.saveStatus()).toEqual({ state: 'saved-to-hub', outstanding: 0 }));
  });

  it('applies what the Hub changed to the open editor document and refreshes the derived data, without sending it back', async () => {
    const bridge = fakeSaveSphereBridge();
    bridge.seedItem({ id: 'n1' });
    const { doc, session } = open(bridge);
    await vi.waitFor(() => expect(session.synced()).toBe(true));
    await bridge.appendDocUpdate({ itemId: 'n1', update: updateToBase64(updateOf((d) => paragraph(d, 'from the Hub', 'h1'))) });
    const before = appends(bridge).length;
    bridge.emitChanged({ source: 'sync', docs: ['n1'] });
    await vi.waitFor(() => expect(texts(doc)).toEqual(['from the Hub']));
    await vi.waitFor(() => expect(bridge.calls.some((c) => c.method === 'setDerived')).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(appends(bridge)).toHaveLength(before);
  });

  it('repairs duplicate block IDs when a live note opens and stores the repair', async () => {
    const bridge = fakeSaveSphereBridge();
    bridge.seedItem({ id: 'n1' });
    await bridge.appendDocUpdate({ itemId: 'n1', update: updateToBase64(updateOf((d) => { paragraph(d, 'a', 'dup'); paragraph(d, 'b', 'dup'); })) });
    const before = appends(bridge).length;
    const { doc, session } = open(bridge);
    await vi.waitFor(() => expect(session.synced()).toBe(true));
    expect(findDuplicateBlockIds(doc).size).toBe(0);
    expect(appends(bridge)).toHaveLength(before + 1);
  });

  it('leaves a trashed note untouched (no repair)', async () => {
    const bridge = fakeSaveSphereBridge();
    bridge.seedItem({ id: 'n1', trashedAt: '2026-12-01T00:00:00.000Z' });
    await bridge.appendDocUpdate({ itemId: 'n1', update: updateToBase64(updateOf((d) => { paragraph(d, 'a', 'dup'); paragraph(d, 'b', 'dup'); })) });
    const before = appends(bridge).length;
    const { doc, session } = open(bridge);
    await vi.waitFor(() => expect(session.synced()).toBe(true));
    expect(findDuplicateBlockIds(doc).size).toBe(1);
    expect(appends(bridge)).toHaveLength(before);
  });

  it('refuses a missing note and a file item, and reports a build without the bridge as unavailable', async () => {
    const bridge = fakeSaveSphereBridge();
    bridge.seedItem({ id: 'f1', type: 'file' });
    const missing = open(bridge, 'nope');
    await vi.waitFor(() => expect(missing.session.connection()).toBe('refused'));
    expect(missing.session.issue()?.error.kind).toBe('not-found');
    const file = open(bridge, 'f1');
    await vi.waitFor(() => expect(file.session.connection()).toBe('refused'));
    const none = open(undefined);
    expect(none.session.connection()).toBe('unavailable');
  });

  it('shows failed when the replica refuses a change and sends it again on Retry', async () => {
    const bridge = fakeSaveSphereBridge();
    bridge.seedItem({ id: 'n1' });
    const { doc, session } = open(bridge);
    await vi.waitFor(() => expect(session.synced()).toBe(true));
    const original = bridge.appendDocUpdate;
    bridge.appendDocUpdate = () => Promise.resolve({ ok: false, error: { code: 'not-found', message: 'gone' } });
    paragraph(doc, 'kept in the editor', 'b1');
    await vi.waitFor(() => expect(session.saveStatus().state).toBe('failed'));
    expect(session.issue()).not.toBeNull();
    bridge.appendDocUpdate = original;
    session.retry();
    await vi.waitFor(() => expect(session.saveStatus().state).toBe('locally-saved'));
    const replay = createNoteDoc();
    for (const call of appends(bridge)) Y.applyUpdate(replay, updateFromBase64(call.update));
    expect(texts(replay)).toEqual(['kept in the editor']);
  });
});

describe('replica save state to the PD-164 chip', () => {
  it('maps every state, including locally saved, and clamps the count', () => {
    for (const state of ['locally-saved', 'pending-upload', 'saved-to-hub', 'failed'] as const) {
      expect(saveStatusFromReplica({ state, outstanding: 2 })).toEqual({ state, outstanding: 2 });
    }
    expect(saveStatusFromReplica({ state: 'saved-to-hub', outstanding: -1 })).toEqual({ state: 'saved-to-hub', outstanding: 0 });
  });
});
