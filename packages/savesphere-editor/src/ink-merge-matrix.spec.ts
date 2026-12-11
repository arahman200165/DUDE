// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import {
  BLOCK_ID_ATTR, META_FIELD, blockIdOf, collectBlocks, contentFragment, createNoteDoc, currentStrokeHash, extractFromDoc, inkMapName, inkMapNames, isRecordStale, plainTextOf, readRecord, recognitionMapNames, writeRecord,
} from '@dude-devtools/savesphere-doc';
import { InkStore, packStrokeData, translation, type InkPoint, type PlacedStroke } from '@dude-devtools/savesphere-ink';
import { BRIDGE_PROTOCOL_VERSION, bytesOf, bytesToBase64, parseToNative, type ToEditorMessage, type ToNativeMessage } from './bridge.js';
import { createEditorHost, type EditorHost } from './editor-host.js';
import { convertInkSelectionToText } from './ink-convert.js';

/**
 * The editor leg of the offline additive-merge matrix for ink (32-SS4, Milestone 975): convert to text (`ink-convert.ts`) on one replica against edits on the other two, with the Android replica driven
 * through the REAL editor host (bridge frames in, `update` frames out), which is the document path the Android WebView runs. `agent` is the desktop replica and `hub` the Hub's document, both plain
 * `Y.Doc`s here (their own paths are covered by `packages/savesphere-doc`, `apps/hub` and `apps/web`). Every scenario converges in every delivery order.
 */
type Role = 'agent' | 'android' | 'hub';
const ROLES: readonly Role[] = ['agent', 'android', 'hub'];
const CLIENT: Record<'agent' | 'hub', number> = { agent: 1101, hub: 3303 };
const ORIGIN = { kind: 'matrix-ink-local' };

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  return items.flatMap((item, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]));
}

const stroke = (id: string, y = 10): PlacedStroke => ({
  id, tool: 'pen', brush: 'pressure-pen', size: 2.4, color: 'auto', startTime: 1000,
  points: Array.from({ length: 8 }, (_, i) => ({ x: 10 + i * 6, y: y + i, t: i * 8, pressure: 0.5, tilt: 0.7, orientation: 3.9 })),
});
const element = (name: string, blockId: string, text?: string): Y.XmlElement => {
  const el = new Y.XmlElement(name);
  el.setAttribute(BLOCK_ID_ATTR, blockId);
  if (text !== undefined) {
    const t = new Y.XmlText();
    el.insert(0, [t]);
    t.insert(0, text);
  }
  return el;
};

/** The base note: a paragraph, an ink block with three strokes and a recognition record of two lines, a paragraph. */
function baseNote(): Y.Doc {
  const doc = createNoteDoc();
  doc.clientID = 7;
  contentFragment(doc).insert(0, [element('paragraph', 'p1', 'Intro'), element('inkBlock', 'ink1'), element('paragraph', 'p2', 'Outro')]);
  new InkStore(doc, { container: inkMapName('ink1') }).addMany([stroke('s1', 10), stroke('s2', 40), stroke('s3', 70)]);
  const written = writeRecord(doc, 'ink1', {
    lines: [{ text: 'hello', strokeIds: ['s1', 's2'] }, { text: 'world', strokeIds: ['s3'] }],
    engine: 'base-engine', engineVersion: '1', language: 'en', strokeHash: currentStrokeHash(doc, 'ink1'), recognizedAt: 1_700_000_000_000, source: 'device',
  });
  expect(written).toBe('written');
  return doc;
}
const BASE = Y.encodeStateAsUpdate(baseNote());
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

function canon(doc: Y.Doc): unknown {
  const ink: Record<string, unknown> = {};
  for (const name of inkMapNames(doc)) {
    const snapshot = new InkStore(doc, { container: name }).snapshot();
    if (Object.keys(snapshot).length > 0) ink[name] = snapshot;
  }
  const records: Record<string, unknown> = {};
  for (const name of recognitionMapNames(doc)) {
    const json = doc.getMap(name).toJSON();
    if (Object.keys(json).length > 0) records[name] = json;
  }
  return { content: contentFragment(doc).toString(), meta: doc.getMap(META_FIELD).toJSON(), ink, records, sv: hex(Y.encodeStateVector(doc)) };
}

function fork(role: 'agent' | 'hub'): Y.Doc {
  const doc = createNoteDoc();
  doc.clientID = CLIENT[role];
  Y.applyUpdate(doc, BASE);
  return doc;
}
const capture = (doc: Y.Doc, edit: () => void): Uint8Array[] => {
  const out: Uint8Array[] = [];
  const listener = (u: Uint8Array): void => void out.push(u);
  doc.on('update', listener);
  try {
    edit();
  } finally {
    doc.off('update', listener);
  }
  return out;
};

// ---- the Android replica: the real editor host ------------------------------------------------------------------------------------------------------------------------------------------------------

const frame = (message: ToEditorMessage): string => JSON.stringify({ v: BRIDGE_PROTOCOL_VERSION, ...message });
const tick = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface AndroidReplica {
  host: EditorHost;
  posted: ToNativeMessage[];
  /** The updates the host sent native, in order. */
  updates(): Uint8Array[];
  /** The host's whole document as the `request-snapshot` reply gives it. */
  snapshot(): Y.Doc;
}

function android(): AndroidReplica {
  const root = document.createElement('div');
  document.body.appendChild(root);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((() => null) as never);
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
  host.receive(frame({ type: 'init', itemId: 'item-1', readOnly: false, stateBase64: bytesToBase64(BASE) }));
  return {
    host,
    posted,
    updates: () => posted.filter((m): m is Extract<ToNativeMessage, { type: 'update' }> => m.type === 'update').map((m) => bytesOf(m.updateBase64)),
    snapshot: () => {
      host.receive(frame({ type: 'request-snapshot' }));
      const message = [...posted].reverse().find((m): m is Extract<ToNativeMessage, { type: 'snapshot' }> => m.type === 'snapshot')!;
      const doc = createNoteDoc();
      Y.applyUpdate(doc, bytesOf(message.stateBase64));
      return doc;
    },
  };
}

function strokeFrame(blockId: string, id: string, y = 120): ToEditorMessage {
  const points: InkPoint[] = Array.from({ length: 10 }, (_, i) => ({ x: 20 + i * 8, y: y + (i % 3) * 5, t: i * 8, pressure: 0.6, tilt: 0, orientation: 0 }));
  return { type: 'ink-stroke', blockId, strokeId: id, dataBase64: bytesToBase64(packStrokeData({ tool: 'pen', brush: 'pressure-pen', size: 2.4, startTime: 500, points })) };
}

let hosts: EditorHost[] = [];
beforeEach(() => {
  document.body.innerHTML = '';
  hosts = [];
});
afterEach(() => {
  for (const h of hosts) h.destroy();
  vi.restoreAllMocks();
});

// ---- the matrix -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

type Bundles = Record<Role, Uint8Array[]>;

/** Every order of whole bundles on a fresh fork, one merged update, and a shuffled duplicate delivery must end in the same state. Returns the first. */
function converge(bundles: Bundles): Y.Doc {
  const results: Array<{ label: string; doc: Y.Doc }> = [];
  for (const order of permutations(ROLES)) {
    const doc = fork('agent');
    for (const role of order) for (const u of bundles[role]) Y.applyUpdate(doc, u);
    results.push({ label: order.join('>'), doc });
  }
  const merged = fork('hub');
  Y.applyUpdate(merged, Y.mergeUpdates(ROLES.flatMap((r) => bundles[r])));
  results.push({ label: 'one merged update', doc: merged });
  const all = ROLES.flatMap((r) => bundles[r]);
  const reversed = fork('hub');
  for (const u of [...all].reverse().concat(all)) Y.applyUpdate(reversed, u);
  results.push({ label: 'reversed with duplicates', doc: reversed });
  const expected = canon(results[0]!.doc);
  for (const r of results) {
    expect(canon(r.doc), r.label).toEqual(expected);
    expect(r.doc.store.pendingStructs, `${r.label} pending`).toBeNull();
  }
  return results[0]!.doc;
}

const strokeIds = (doc: Y.Doc, blockId = 'ink1'): string[] => [...doc.getMap(inkMapName(blockId)).keys()].sort();
const topLevel = (doc: Y.Doc): Array<[string, string]> => collectBlocks(contentFragment(doc)).map((b) => [b.element.nodeName, blockIdOf(b.element) ?? ''] as [string, string]);
const paragraphTexts = (doc: Y.Doc): string[] =>
  collectBlocks(contentFragment(doc)).filter((b) => b.element.nodeName === 'paragraph').map((b) => ((b.element.get(0) as Y.XmlText | undefined) ? plainTextOf(b.element.get(0) as Y.XmlText) : ''));

function convertOnAgent(selection: string[], makeId = () => 'converted1'): { doc: Y.Doc; updates: Uint8Array[]; undo: Y.UndoManager } {
  const doc = fork('agent');
  const store = new InkStore(doc, { container: inkMapName('ink1'), origin: ORIGIN });
  const undo = new Y.UndoManager(store.map, { trackedOrigins: new Set<unknown>([ORIGIN]), captureTimeout: 1e12 });
  let result!: ReturnType<typeof convertInkSelectionToText>;
  const updates = capture(doc, () => {
    result = convertInkSelectionToText(doc, 'ink1', selection, { origin: ORIGIN, undoManager: undo, makeId });
  });
  expect(result).toMatchObject({ ok: true });
  return { doc, updates, undo };
}

describe('ink merge matrix: convert to text against edits on other replicas', () => {
  it('convert (agent) against an added stroke (the Android host) and a Hub re-recognition: the paragraph appears once, the converted strokes are gone, the new stroke and the rest stay, and the record goes stale', async () => {
    const agent = convertOnAgent(['s1', 's2']);
    const a = android();
    a.host.receive(frame(strokeFrame('ink1', 'late-stroke')));
    a.host.flush();
    await tick(5);
    const androidUpdates = a.updates();
    expect(androidUpdates.length).toBeGreaterThan(0);
    const hub = fork('hub');
    const hubUpdates = capture(hub, () => {
      expect(writeRecord(hub, 'ink1', {
        lines: [{ text: 'hello', strokeIds: ['s1', 's2'] }, { text: 'world', strokeIds: ['s3'] }],
        engine: 'hub-engine', engineVersion: '2', language: 'en', strokeHash: currentStrokeHash(hub, 'ink1'), recognizedAt: 1_700_000_000_500, source: 'hub',
      }, 'hub-origin')).toBe('written');
    });

    const merged = converge({ agent: agent.updates, android: androidUpdates, hub: hubUpdates });
    expect(strokeIds(merged)).toEqual(['late-stroke', 's3']);
    expect(paragraphTexts(merged)).toEqual(['Intro', 'hello', 'Outro']);
    expect(topLevel(merged)).toEqual([['paragraph', 'p1'], ['inkBlock', 'ink1'], ['paragraph', 'converted1'], ['paragraph', 'p2']]);
    // the record describes strokes that changed: stale on every replica, and still indexed
    expect(isRecordStale(merged, 'ink1')).toBe(true);
    expect(readRecord(merged, 'ink1')!.lines).toHaveLength(2);
    expect(extractFromDoc(merged).passages.map((p) => p.fieldKind)).toEqual(['paragraph', 'ink', 'paragraph', 'paragraph']);

    // The Android host, given what the other two did, ends in the merged document too.
    a.host.receive(frame({ type: 'remote-updates', updates: [...agent.updates, ...hubUpdates].map(bytesToBase64) }));
    await tick(5);
    expect(canonWithoutVector(a.snapshot())).toEqual(canonWithoutVector(merged));
  });

  it('convert against a recolour and a move of a converted stroke: the erase wins, the unconverted stroke keeps its recolour, no stroke comes back', async () => {
    const agent = convertOnAgent(['s1', 's2']);
    const androidDoc = fork('hub');
    androidDoc.clientID = 2202;
    const androidUpdates = capture(androidDoc, () => {
      const store = new InkStore(androidDoc, { container: inkMapName('ink1') });
      store.recolour(['s1', 's3'], '#ff0000');
      store.transform(['s2', 's3'], translation(10, 10));
    });
    const merged = converge({ agent: agent.updates, android: androidUpdates, hub: [] });
    expect(strokeIds(merged)).toEqual(['s3']);
    expect(new InkStore(merged, { container: inkMapName('ink1') }).snapshot()['s3']).toMatchObject({ c: '#ff0000', x: [10, 10] });
    expect(paragraphTexts(merged)).toEqual(['Intro', 'hello', 'Outro']);
    // a replay of everything, in any order, never resurrects s1 or s2 and writes nothing
    const replay = fork('hub');
    for (const u of [...androidUpdates, ...agent.updates, ...androidUpdates]) Y.applyUpdate(replay, u);
    expect(strokeIds(replay)).toEqual(['s3']);
  });

  it('undo of the conversion after an added stroke arrived undoes only the conversion: the paragraph goes, the converted strokes return, the other replica\'s stroke stays', () => {
    const agent = convertOnAgent(['s1', 's2']);
    const other = fork('hub');
    const added = capture(other, () => new InkStore(other, { container: inkMapName('ink1') }).add(stroke('theirs', 100)));
    for (const u of added) Y.applyUpdate(agent.doc, u);
    expect(strokeIds(agent.doc)).toEqual(['s3', 'theirs']);
    agent.undo.undo();
    expect(strokeIds(agent.doc)).toEqual(['s1', 's2', 's3', 'theirs']);
    expect(paragraphTexts(agent.doc)).toEqual(['Intro', 'Outro']);
    // and the old record is fresh for the restored set only when nothing else changed: here `theirs` made it stale, which the scheduler would re-run
    expect(isRecordStale(agent.doc, 'ink1')).toBe(true);
  });

  it('two conversions of the same selection on two replicas insert two paragraphs (one per replica) and no stroke is left: the cost of a double convert is visible text, never lost ink', () => {
    const first = convertOnAgent(['s1', 's2'], () => 'convA');
    const second = fork('hub');
    const undo = new Y.UndoManager(second.getMap(inkMapName('ink1')), { trackedOrigins: new Set<unknown>([ORIGIN]) });
    const secondUpdates = capture(second, () => {
      expect(convertInkSelectionToText(second, 'ink1', ['s1', 's2'], { origin: ORIGIN, undoManager: undo, makeId: () => 'convB' })).toMatchObject({ ok: true });
    });
    const merged = converge({ agent: first.updates, android: [], hub: secondUpdates });
    expect(strokeIds(merged)).toEqual(['s3']);
    expect(paragraphTexts(merged).filter((t) => t === 'hello')).toHaveLength(2);
    expect(topLevel(merged).map(([, id]) => id).sort()).toEqual(['convA', 'convB', 'ink1', 'p1', 'p2']);
  });
});

/** The document without its state vector: the Android host's own repair-free document has the same clocks, but the snapshot path re-encodes. */
function canonWithoutVector(doc: Y.Doc): unknown {
  const { sv: _sv, ...rest } = canon(doc) as { sv: string };
  return rest;
}
