// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import {
  BLOCK_ID_ATTR, EDITOR_SCHEMA_VERSION, META_FIELD, SCHEMA_VERSION_META_KEY, contentFragment, createNoteDoc, inkMapName, inkSidecarsOf, noteToMarkdown,
} from '@dude-devtools/savesphere-doc';
import { applyMarkdownEdit } from '@dude-devtools/savesphere-doc/markdown-apply';
import { InkStore, packStrokeData, type InkPoint, type PlacedStroke } from '@dude-devtools/savesphere-ink';
import { BRIDGE_PROTOCOL_VERSION, bytesOf, bytesToBase64, parseToNative, type ToEditorMessage, type ToNativeMessage } from './bridge.js';
import { createEditorHost, type EditorHost } from './editor-host.js';
import { documentSchemaVersion, editorCompatibility } from './compatibility.js';

/**
 * Schema-version compatibility of the editor, from the current (version 2) build's side (32-SS4, Milestone 975, PD-223): the version is written to a document's `meta` map only when the first ink block or
 * image is inserted and never on open, a remote update that raises it goes read-only mid-session, and the Markdown view of ink and image blocks keeps its ` ^id` lines across an edit. The version-1 build
 * reading a version-2 document is `ink-schema-compat-v1.spec.ts` (it needs the module mocked).
 */
const frame = (message: ToEditorMessage): string => JSON.stringify({ v: BRIDGE_PROTOCOL_VERSION, ...message });
const tick = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');
const SHA = 'd'.repeat(64);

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

/** A version-1 style note: text only, no `meta` version. */
function textNote(): Y.Doc {
  const doc = createNoteDoc();
  doc.clientID = 7;
  contentFragment(doc).insert(0, [el('paragraph', 'p1', {}, 'Hello'), el('paragraph', 'p2', {}, 'World')]);
  return doc;
}
/** A note that already carries ink and an image, with the version recorded as an inserting editor would. */
function inkNote(): Y.Doc {
  const doc = createNoteDoc();
  doc.clientID = 7;
  contentFragment(doc).insert(0, [el('paragraph', 'p1', {}, 'Intro'), el('inkBlock', 'ink1', { height: '240', paper: 'none' }), el('image', 'img1', { sha256: SHA, alt: 'a chart', width: '480' }), el('paragraph', 'p2', {}, 'Outro')]);
  new InkStore(doc, { container: inkMapName('ink1') }).addMany([stroke('s1', 10), stroke('s2', 50)]);
  new InkStore(doc, { container: inkMapName('img1') }).add(stroke('o1', 30));
  doc.getMap(META_FIELD).set(SCHEMA_VERSION_META_KEY, EDITOR_SCHEMA_VERSION);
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
  // jsdom has no layout: ProseMirror's scroll-into-view after an insert asks for client rects.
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

describe('the schema version is written only when ink or an image is first inserted', () => {
  it('opening a note without ink or images, editing its text, and flushing never writes the version into meta', async () => {
    const doc = textNote();
    const page = open(doc);
    expect(page.of('update-required')).toEqual([]);
    expect(documentSchemaVersion(page.snapshot())).toBeNull();
    page.host.flush();
    await tick(5);
    expect(page.of('update')).toEqual([]);
    // a text edit goes out as an update that carries no meta write either
    page.host.editor()!.commands.insertContentAt(1, 'typed ');
    page.host.flush();
    await tick(5);
    expect(page.of('update').length).toBeGreaterThan(0);
    const after = page.snapshot();
    expect(documentSchemaVersion(after)).toBeNull();
    expect(after.getMap(META_FIELD).size).toBe(0);
    expect(contentFragment(after).toString()).toContain('typed Hello');
  });

  it('opening a note that already has ink changes nothing: no update frame, no meta write, the state bytes are identical', async () => {
    const doc = inkNote();
    const original = Y.encodeStateAsUpdate(doc);
    const page = open(doc);
    page.host.flush();
    await tick(5);
    expect(page.of('update')).toEqual([]);
    expect(hex(Y.encodeStateAsUpdate(page.snapshot()))).toBe(hex(original));
    expect(documentSchemaVersion(page.snapshot())).toBe(EDITOR_SCHEMA_VERSION);
  });

  it('inserting the first ink block records the current version once, in the same editor session, and a second insert writes it no more', async () => {
    const page = open(textNote());
    expect(documentSchemaVersion(page.snapshot())).toBeNull();
    page.host.receive(frame({ type: 'ink-command', command: 'insert-block' }));
    page.host.flush();
    await tick(5);
    expect(documentSchemaVersion(page.snapshot())).toBe(EDITOR_SCHEMA_VERSION);
    const versionWrites = (): number => {
      let n = 0;
      for (const u of page.of('update')) {
        const probe = createNoteDoc();
        probe.getMap(META_FIELD).observe((e) => { if (e.keysChanged.has(SCHEMA_VERSION_META_KEY)) n += 1; });
        Y.applyUpdate(probe, bytesOf(u.updateBase64));
      }
      return n;
    };
    expect(versionWrites()).toBe(1);
    page.host.receive(frame({ type: 'ink-command', command: 'insert-block' }));
    page.host.flush();
    await tick(5);
    expect(versionWrites()).toBe(1);
  });
});

describe('a remote update that raises the version mid-session', () => {
  const raised = (version: number): string => {
    const newer = createNoteDoc();
    newer.clientID = 9001;
    newer.getMap(META_FIELD).set(SCHEMA_VERSION_META_KEY, version);
    return bytesToBase64(Y.encodeStateAsUpdate(newer));
  };

  it('goes read-only once, says update-required once, refuses strokes and inserts afterwards, and cannot be made editable again', async () => {
    const page = open(inkNote());
    expect(page.host.editor()!.isEditable).toBe(true);
    page.host.receive(frame({ type: 'ink-stroke', blockId: 'ink1', strokeId: 'before', dataBase64: strokeData() }));
    await tick(5);
    expect(page.snapshot().getMap(inkMapName('ink1')).has('before')).toBe(true);

    page.host.receive(frame({ type: 'remote-update', updateBase64: raised(EDITOR_SCHEMA_VERSION + 1) }));
    expect(page.of('update-required')).toEqual([{ type: 'update-required', documentVersion: EDITOR_SCHEMA_VERSION + 1, supportedVersion: EDITOR_SCHEMA_VERSION }]);
    expect(page.host.editor()!.isEditable).toBe(false);
    // a second remote update (even a higher version) does not repeat the message
    page.host.receive(frame({ type: 'remote-update', updateBase64: raised(EDITOR_SCHEMA_VERSION + 2) }));
    expect(page.of('update-required')).toHaveLength(1);

    const marks = page.posted.length;
    page.host.receive(frame({ type: 'ink-stroke', blockId: 'ink1', strokeId: 'after', dataBase64: strokeData() }));
    page.host.receive(frame({ type: 'ink-command', command: 'insert-block' }));
    page.host.receive(frame({ type: 'set-read-only', readOnly: false }));
    page.host.flush();
    await tick(5);
    expect(page.host.editor()!.isEditable).toBe(false);
    expect(page.posted.slice(marks).filter((m) => m.type === 'update')).toEqual([]);
    expect(page.posted.slice(marks).filter((m) => m.type === 'ink-cancel')).toEqual([{ type: 'ink-cancel', blockId: 'ink1', strokeId: 'after', reason: 'read-only' }]);
    const state = page.snapshot();
    expect(state.getMap(inkMapName('ink1')).has('after')).toBe(false);
    expect(state.getMap(inkMapName('ink1')).has('before')).toBe(true);
  });

  it('a remote update at the current version, or lower, changes nothing', () => {
    const page = open(inkNote());
    page.host.receive(frame({ type: 'remote-update', updateBase64: raised(EDITOR_SCHEMA_VERSION) }));
    page.host.receive(frame({ type: 'remote-update', updateBase64: raised(1) }));
    expect(page.of('update-required')).toEqual([]);
    expect(page.host.editor()!.isEditable).toBe(true);
  });
});

function strokeData(): string {
  const points: InkPoint[] = Array.from({ length: 10 }, (_, i) => ({ x: 20 + i * 8, y: 60 + (i % 3) * 5, t: i * 8, pressure: 0.6, tilt: 0, orientation: 0 }));
  return bytesToBase64(packStrokeData({ tool: 'pen', brush: 'pressure-pen', size: 2.4, startTime: 500, points }));
}

describe('editorCompatibility for the version this build supports', () => {
  it('writes nothing and reports the recorded version', () => {
    const doc = inkNote();
    const before = hex(Y.encodeStateAsUpdate(doc));
    expect(editorCompatibility(doc)).toEqual({ writable: true, reason: null, documentVersion: EDITOR_SCHEMA_VERSION, supportedVersion: EDITOR_SCHEMA_VERSION });
    expect(editorCompatibility(doc, 1)).toMatchObject({ writable: false, reason: 'update-required', documentVersion: EDITOR_SCHEMA_VERSION, supportedVersion: 1 });
    expect(hex(Y.encodeStateAsUpdate(doc))).toBe(before);
  });
});

describe('Markdown of ink and image blocks across an edit', () => {
  const inkState = (doc: Y.Doc): string => JSON.stringify(['ink:ink1', 'ink:img1'].map((name) => new InkStore(doc, { container: name }).snapshot()));

  it('exports the opaque lines with their IDs and one SVG sidecar per block, and an edit of the text keeps every line, ID, stroke and sidecar', () => {
    const doc = inkNote();
    const md = noteToMarkdown(doc);
    expect(md).toContain('![ink](item.ink/ink1.svg) ^ink1');
    expect(md).toContain(`![a chart](/api/v1/savesphere/blobs/${SHA}) ^img1`);
    const sidecars = inkSidecarsOf(doc);
    expect(sidecars.map((s) => s.fileName)).toEqual(['ink1.svg', 'img1.svg']);

    const edited = md.replace('Outro ^p2', 'Outro, edited ^p2').replace('Intro ^p1', 'A new intro ^p1');
    const report = applyMarkdownEdit(doc, md, edited, { trustBlockIds: true });
    expect(report.notes).toEqual([]);
    const after = noteToMarkdown(doc);
    expect(after).toBe(edited);
    expect(after.split('\n').filter((line) => /\^(ink1|img1)$/.test(line))).toEqual(['![ink](item.ink/ink1.svg) ^ink1', `![a chart](/api/v1/savesphere/blobs/${SHA}) ^img1`]);
    expect(inkSidecarsOf(doc).map((s) => s.svg)).toEqual(sidecars.map((s) => s.svg));
    expect(inkState(doc)).toBe(inkState(inkNote()));
  });

  it('an edit INSIDE an ink or image line is ignored with a note (opaque), the ID suffix stays, and nothing about the strokes or the image changes', () => {
    const doc = inkNote();
    const before = inkState(doc);
    const md = noteToMarkdown(doc);
    const tampered = md.replace('![ink](item.ink/ink1.svg) ^ink1', '![hacked](elsewhere.svg) ^ink1').replace('![a chart]', '![other alt]');
    const report = applyMarkdownEdit(doc, md, tampered, { trustBlockIds: true });
    expect(report.notes.length).toBeGreaterThanOrEqual(2);
    expect(noteToMarkdown(doc)).toBe(md);
    expect(inkState(doc)).toBe(before);
    expect(contentFragment(doc).toString()).toContain('alt="a chart"');
  });

  it('deleting the ink line deletes the block and its strokes; deleting nothing else; the other ^id lines are untouched', () => {
    const doc = inkNote();
    const md = noteToMarkdown(doc);
    applyMarkdownEdit(doc, md, md.replace('![ink](item.ink/ink1.svg) ^ink1\n\n', ''), { trustBlockIds: true });
    const after = noteToMarkdown(doc);
    expect(after).not.toContain('^ink1');
    expect(after).toContain('^img1');
    expect(doc.getMap(inkMapName('ink1')).size).toBe(0);
    expect(doc.getMap(inkMapName('img1')).size).toBe(1);
  });
});
