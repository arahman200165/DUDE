import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { createDesktopDocTransport } from './desktop-doc.transport';
import { SaveSphereDocSession } from './doc-session';
import { FakeDocHub } from './testing/fake-doc-hub';
import { fakeSaveSphereBridge } from '../platform/testing/fake-savesphere-bridge';

const sessions: SaveSphereDocSession[] = [];
afterEach(() => {
  for (const session of sessions.splice(0)) session.destroy();
  vi.useRealTimers();
});

describe('opening a document by id (the PDF annotation layer)', () => {
  it('sends the layer doc_id with the open, and none for a note', () => {
    vi.useFakeTimers();
    const hub = new FakeDocHub();
    const layer = new SaveSphereDocSession({ itemId: 'item_1', docId: 'pdf-annotations:att_1:abc', doc: new Y.Doc(), transport: hub.transport });
    const note = new SaveSphereDocSession({ itemId: 'item_2', doc: new Y.Doc(), transport: hub.transport });
    sessions.push(layer, note);
    hub.pump();
    const opens = hub.connections.map((c) => c.sent.find((s) => s.control?.type === 'open')?.control);
    expect(opens[0]).toMatchObject({ type: 'open', item: 'item_1', doc: 'pdf-annotations:att_1:abc' });
    expect(opens[1]).toMatchObject({ type: 'open', item: 'item_2' });
    expect(opens[1]).not.toHaveProperty('doc');
  });

  it('is refused by the desktop link, which has no replica for an annotation layer yet', async () => {
    const bridge = fakeSaveSphereBridge();
    bridge.seedItem({ id: 'f1', type: 'file' });
    const session = new SaveSphereDocSession({ itemId: 'f1', docId: 'pdf-annotations:att_1:abc', doc: new Y.Doc(), transport: createDesktopDocTransport({ bridge: () => bridge }) });
    sessions.push(session);
    await vi.waitFor(() => expect(session.connection()).toBe('refused'));
    expect(session.writable()).toBe(false);
  });
});
