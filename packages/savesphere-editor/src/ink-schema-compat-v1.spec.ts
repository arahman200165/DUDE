// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

// A "version 1 build": the editor reads the supported schema version from `EDITOR_SCHEMA_VERSION` of the document package, so mocking that one export makes `editorCompatibility`, the editor host and the
// insert paths behave as the build that shipped before inkBlock and image existed. (The document package's own schema, which the specs build their notes with, is unchanged.)
vi.mock('@dude-devtools/savesphere-doc', async (importOriginal) => ({ ...(await importOriginal<typeof import('@dude-devtools/savesphere-doc')>()), EDITOR_SCHEMA_VERSION: 1 }));

import { BLOCK_ID_ATTR, EDITOR_SCHEMA_VERSION, META_FIELD, SCHEMA_VERSION_META_KEY, contentFragment, createNoteDoc, findDuplicateBlockIds, inkMapName, recognitionMapName, writeRecord, currentStrokeHash, readRecord } from '@dude-devtools/savesphere-doc';
import { InkStore, packStrokeData, type InkPoint, type PlacedStroke } from '@dude-devtools/savesphere-ink';
import { BRIDGE_PROTOCOL_VERSION, bytesOf, bytesToBase64, parseToNative, type ToEditorMessage, type ToNativeMessage } from './bridge.js';
import { createEditorHost, type EditorHost } from './editor-host.js';
import { documentSchemaVersion, editorCompatibility } from './compatibility.js';

/**
 * A version-1 build opening a version-2 document (32-SS4, Milestone 975, PD-223): `editorCompatibility` says update-required, the host opens an UNBOUND, EMPTY, READ-ONLY editor (a bound one would
 * delete the nodes it cannot build), never repairs or writes anything, tells native once, and the document, re-encoded afterwards, is byte-for-byte what it was: no node, stroke or record is lost.
 */
const frame = (message: ToEditorMessage): string => JSON.stringify({ v: BRIDGE_PROTOCOL_VERSION, ...message });
const tick = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');
const SHA = 'e'.repeat(64);

const stroke = (id: string, y = 10): PlacedStroke => ({
  id, tool: 'pen', brush: 'pressure-pen', size: 2.4, color: 'auto', startTime: 1000,
  points: Array.from({ length: 8 }, (_, i) => ({ x: 10 + i * 6, y: y + i, t: i * 8, pressure: 0.5, tilt: 0.7, orientation: 3.9 })),
});
const el = (name: string, blockId: string, attrs: Record<string, string> = {}, text?: string): Y.XmlElement => {
  const node = new Y.XmlElement(name);
  node.setAttribute(BLOCK_ID_ATTR, blockId);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (text !== undefined) {
    const t = new Y.XmlText();
    node.insert(0, [t]);
    t.insert(0, text);
  }
  return node;
};

/** A version-2 note: ink block with strokes and a recognition record, an image with an overlay, text, and a duplicated block ID that a writable build would repair on open. */
function version2Note(): Y.Doc {
  const doc = createNoteDoc();
  doc.clientID = 7;
  contentFragment(doc).insert(0, [
    el('paragraph', 'p1', {}, 'Intro'),
    el('inkBlock', 'ink1', { height: '240', paper: 'ruled' }),
    el('image', 'img1', { sha256: SHA, alt: 'chart', width: '480' }),
    el('paragraph', 'dup', {}, 'one'),
    el('paragraph', 'dup', {}, 'two'),
  ]);
  new InkStore(doc, { container: inkMapName('ink1') }).addMany([stroke('s1', 10), stroke('s2', 50)]);
  new InkStore(doc, { container: inkMapName('img1') }).add(stroke('o1', 30));
  expect(writeRecord(doc, 'ink1', { lines: [{ text: 'hello', strokeIds: ['s1'] }], engine: 'e', engineVersion: '1', language: 'en', strokeHash: currentStrokeHash(doc, 'ink1'), recognizedAt: 5, source: 'device' })).toBe('written');
  doc.getMap(META_FIELD).set(SCHEMA_VERSION_META_KEY, 2);
  return doc;
}

interface Page {
  host: EditorHost;
  posted: ToNativeMessage[];
  of<T extends ToNativeMessage['type']>(type: T): Array<Extract<ToNativeMessage, { type: T }>>;
  snapshot(): Y.Doc;
}
let hosts: EditorHost[] = [];
function open(doc: Y.Doc, readOnly = false): Page {
  const root = document.createElement('div');
  document.body.appendChild(root);
  const posted: ToNativeMessage[] = [];
  const host = createEditorHost({
    element: root,
    flushDelayMs: 1,
    post: (raw) => {
      const parsed = parseToNative(raw);
      if (!parsed.ok) throw new Error(`the host posted a frame native refuses: ${parsed.detail}`);
      posted.push(parsed.message);
    },
  });
  hosts.push(host);
  host.receive(frame({ type: 'init', itemId: 'item-1', readOnly, stateBase64: bytesToBase64(Y.encodeStateAsUpdate(doc)) }));
  return {
    host,
    posted,
    of: (type) => posted.filter((m): m is Extract<ToNativeMessage, { type: typeof type }> => m.type === type),
    snapshot: () => {
      host.receive(frame({ type: 'request-snapshot' }));
      const message = [...posted].reverse().find((m): m is Extract<ToNativeMessage, { type: 'snapshot' }> => m.type === 'snapshot')!;
      const copy = createNoteDoc();
      Y.applyUpdate(copy, bytesOf(message.stateBase64));
      return copy;
    },
  };
}

beforeAll(() => {
  const rects = (): DOMRectList => [] as unknown as DOMRectList;
  Range.prototype.getClientRects ??= rects;
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
  Element.prototype.getClientRects ??= rects;
});
beforeEach(() => {
  document.body.innerHTML = '';
  hosts = [];
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((() => null) as never);
});
afterEach(() => {
  for (const h of hosts) h.destroy();
  vi.restoreAllMocks();
});

function strokeData(): string {
  const points: InkPoint[] = Array.from({ length: 10 }, (_, i) => ({ x: 20 + i * 8, y: 60 + (i % 3) * 5, t: i * 8, pressure: 0.6, tilt: 0, orientation: 0 }));
  return bytesToBase64(packStrokeData({ tool: 'pen', brush: 'pressure-pen', size: 2.4, startTime: 500, points }));
}

describe('a version-1 build reading a version-2 document', () => {
  it('is the simulated build: it supports version 1 and the document records 2', () => {
    expect(EDITOR_SCHEMA_VERSION).toBe(1);
    const doc = version2Note();
    expect(documentSchemaVersion(doc)).toBe(2);
    expect(editorCompatibility(doc)).toEqual({ writable: false, reason: 'update-required', documentVersion: 2, supportedVersion: 1 });
  });

  it('opens unbound, empty and read-only, says update-required once, and refuses every way of editing', async () => {
    const doc = version2Note();
    const page = open(doc);
    expect(page.of('update-required')).toEqual([{ type: 'update-required', documentVersion: 2, supportedVersion: 1 }]);
    const editor = page.host.editor()!;
    expect(editor.isEditable).toBe(false);
    // unbound: it shows nothing of the document (a bound editor would try to build the nodes it does not know)
    expect(editor.getText()).toBe('');
    // nothing makes it editable, and no edit gets out
    const marks = page.posted.length;
    page.host.receive(frame({ type: 'set-read-only', readOnly: false }));
    page.host.receive(frame({ type: 'ink-command', command: 'insert-block' }));
    page.host.receive(frame({ type: 'ink-stroke', blockId: 'ink1', strokeId: 'nope', dataBase64: strokeData() }));
    page.host.receive(frame({ type: 'insert-image', sha256: SHA }));
    expect(editor.isEditable).toBe(false);
    page.host.flush();
    await tick(5);
    expect(page.posted.slice(marks).filter((m) => m.type === 'update')).toEqual([]);
    expect(page.of('update-required')).toHaveLength(1);
  });

  it('loses no node, stroke or record: the state re-encoded after the open attempt is byte-identical, with the duplicate ID unrepaired', async () => {
    const doc = version2Note();
    const original = Y.encodeStateAsUpdate(doc);
    expect(findDuplicateBlockIds(doc).get('dup')).toBe(2);
    const page = open(doc);
    page.host.receive(frame({ type: 'ink-stroke', blockId: 'ink1', strokeId: 'nope', dataBase64: strokeData() }));
    page.host.receive(frame({ type: 'ink-command', command: 'insert-block' }));
    page.host.flush();
    await tick(5);
    const after = page.snapshot();
    expect(hex(Y.encodeStateVector(after))).toBe(hex(Y.encodeStateVector(doc)));
    expect(hex(Y.encodeStateAsUpdate(after))).toBe(hex(original));
    expect(findDuplicateBlockIds(after).get('dup')).toBe(2);
    expect([...after.getMap(inkMapName('ink1')).keys()].sort()).toEqual(['s1', 's2']);
    expect([...after.getMap(inkMapName('img1')).keys()]).toEqual(['o1']);
    expect(readRecord(after, 'ink1')?.lines[0]?.text).toBe('hello');
    expect(after.getMap(recognitionMapName('ink1')).size).toBeGreaterThan(0);
    expect(contentFragment(after).toString()).toContain('<inkblock');
    expect(contentFragment(after).toString()).toContain('<image');
    expect(documentSchemaVersion(after)).toBe(2);
  });

  it('a read-only open of the same document behaves the same, and a version-1 document of the same build is still writable', async () => {
    const page = open(version2Note(), true);
    expect(page.of('update-required')).toHaveLength(1);
    expect(page.host.editor()!.isEditable).toBe(false);

    const legacy = createNoteDoc();
    contentFragment(legacy).insert(0, [el('paragraph', 'p1', {}, 'plain')]);
    const writable = open(legacy);
    expect(writable.of('update-required')).toEqual([]);
    expect(writable.host.editor()!.isEditable).toBe(true);
    expect(editorCompatibility(legacy)).toEqual({ writable: true, reason: null, documentVersion: null, supportedVersion: 1 });
    // a document that recorded version 1 is also fine
    const recorded = createNoteDoc();
    recorded.getMap(META_FIELD).set(SCHEMA_VERSION_META_KEY, 1);
    expect(editorCompatibility(recorded).writable).toBe(true);
  });

  it('a remote update that raises a version-1 document to version 2 mid-session sends it read-only too', () => {
    const legacy = createNoteDoc();
    contentFragment(legacy).insert(0, [el('paragraph', 'p1', {}, 'plain')]);
    const page = open(legacy);
    expect(page.host.editor()!.isEditable).toBe(true);
    const newer = createNoteDoc();
    newer.clientID = 9001;
    newer.getMap(META_FIELD).set(SCHEMA_VERSION_META_KEY, 2);
    page.host.receive(frame({ type: 'remote-update', updateBase64: bytesToBase64(Y.encodeStateAsUpdate(newer)) }));
    expect(page.of('update-required')).toEqual([{ type: 'update-required', documentVersion: 2, supportedVersion: 1 }]);
    expect(page.host.editor()!.isEditable).toBe(false);
  });
});
