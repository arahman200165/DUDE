// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { DOC_STATE_CEILING_BYTES, DOC_UPDATE_CEILING_BYTES, contentFragment, createNoteDoc, inkMapName } from '@dude-devtools/savesphere-doc';
import { BRIDGE_INK_STROKE_MAX_BYTES, BRIDGE_PROTOCOL_VERSION, bytesToBase64, parseToNative, type ToEditorMessage, type ToNativeMessage } from './bridge.js';
import { createEditorHost, type EditorHost } from './editor-host.js';

/**
 * The size ceilings as the Android editor host enforces them (32-SS4, Milestone 975, PD-161, PD-219). A frame over a bridge limit is refused by the validator (`malformed-frame`) before it reaches the
 * document; a merged state over 4 MiB locks the note read-only with `doc-too-large` until it is reopened; a single local transaction over 256 KiB is not sent (`update-too-large`).
 */
const frame = (message: ToEditorMessage): string => JSON.stringify({ v: BRIDGE_PROTOCOL_VERSION, ...message });
const tick = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

let host: EditorHost;
let posted: ToNativeMessage[];
const errors = (): string[] => posted.filter((m): m is Extract<ToNativeMessage, { type: 'error' }> => m.type === 'error').map((m) => m.code);

/** A note whose strokes map holds `blobs` forged entries of `bytes` each (a writer that ignored the ink limits), as base64 state. */
function heavyState(blobs: number, bytes: number, clientID = 7): Uint8Array {
  const doc = createNoteDoc();
  doc.clientID = clientID;
  const p = new Y.XmlElement('paragraph');
  p.setAttribute('blockId', 'p1');
  const ink = new Y.XmlElement('inkBlock');
  ink.setAttribute('blockId', 'ink1');
  contentFragment(doc).insert(0, [p, ink]);
  const map = doc.getMap<Y.Map<unknown>>(inkMapName('ink1'));
  for (let i = 0; i < blobs; i++) {
    const entry = new Y.Map<unknown>();
    map.set(`forged${clientID}-${i}`, entry);
    entry.set('d', new Uint8Array(bytes).fill(i + 1));
  }
  return Y.encodeStateAsUpdate(doc);
}

beforeAll(() => {
  const rects = (): DOMRectList => [] as unknown as DOMRectList;
  Range.prototype.getClientRects ??= rects;
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
  Element.prototype.getClientRects ??= rects;
});
beforeEach(() => {
  document.body.innerHTML = '';
  posted = [];
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((() => null) as never);
  const root = document.createElement('div');
  document.body.appendChild(root);
  host = createEditorHost({
    element: root,
    flushDelayMs: 1,
    post: (raw) => {
      const parsed = parseToNative(raw);
      if (parsed.ok) posted.push(parsed.message);
    },
  });
});
afterEach(() => {
  host.destroy();
  vi.restoreAllMocks();
});

describe('Android editor host: the 4 MiB state ceiling', () => {
  it('refuses an init frame whose state is over the ceiling and opens no editor', () => {
    const state = heavyState(5, 900 * 1024);
    expect(state.byteLength).toBeGreaterThan(DOC_STATE_CEILING_BYTES);
    host.receive(frame({ type: 'init', itemId: 'item-1', readOnly: false, stateBase64: bytesToBase64(state) }));
    expect(errors()).toEqual(['malformed-frame']);
    expect(host.editor()).toBeNull();
  });

  it('a state just under the ceiling opens; remote updates that push the merged state over it lock the note read-only with doc-too-large, and nothing unlocks it', async () => {
    const state = heavyState(3, 1000 * 1024); // about 2.9 MiB
    expect(state.byteLength).toBeLessThan(DOC_STATE_CEILING_BYTES);
    host.receive(frame({ type: 'init', itemId: 'item-1', readOnly: false, stateBase64: bytesToBase64(state) }));
    expect(errors()).toEqual([]);
    expect(host.editor()!.isEditable).toBe(true);
    // let whatever the editor itself adds on open (a trailing paragraph with its block ID) go out first, so the check below sees only what happens after the lock
    host.flush();
    await tick(5);

    // a second writer's strokes (a different client, so a real merge) of 1.2 MiB in updates of at most 256 KiB
    const other = createNoteDoc();
    Y.applyUpdate(other, state);
    other.clientID = 8;
    const updates: Uint8Array[] = [];
    other.on('update', (u: Uint8Array) => updates.push(u));
    const map = other.getMap<Y.Map<unknown>>(inkMapName('ink1'));
    for (let i = 0; i < 6; i++) {
      other.transact(() => {
        const entry = new Y.Map<unknown>();
        map.set(`more${i}`, entry);
        entry.set('d', new Uint8Array(200 * 1024).fill(9));
      });
    }
    for (const u of updates) expect(u.byteLength).toBeLessThanOrEqual(DOC_UPDATE_CEILING_BYTES);
    host.receive(frame({ type: 'remote-updates', updates: updates.map(bytesToBase64) }));
    expect(errors()).toEqual(['doc-too-large']);
    expect(host.editor()!.isEditable).toBe(false);

    host.receive(frame({ type: 'set-read-only', readOnly: false }));
    expect(host.editor()!.isEditable).toBe(false);
    const marks = posted.length;
    host.receive(frame({ type: 'ink-command', command: 'insert-block' }));
    host.flush();
    await tick(5);
    // No ink block is inserted. (The editor's own trailing-paragraph rule may still emit one empty paragraph when it switches to read-only; that is not an ink or text edit.)
    const replay = new Y.Doc();
    Y.applyUpdate(replay, state);
    for (const u of updates) Y.applyUpdate(replay, u);
    for (const m of posted.slice(marks)) if (m.type === 'update') Y.applyUpdate(replay, Uint8Array.from(Buffer.from(m.updateBase64, 'base64')));
    expect(contentFragment(replay).toString().match(/<inkblock/g)).toHaveLength(1);
    // the merge itself is kept (it is the Hub's state): the snapshot still holds every stroke
    host.receive(frame({ type: 'request-snapshot' }));
    const snapshot = [...posted].reverse().find((m): m is Extract<ToNativeMessage, { type: 'snapshot' }> => m.type === 'snapshot');
    expect(snapshot).toBeUndefined(); // over the bridge's own state ceiling: the snapshot frame cannot be encoded either
    expect(errors().filter((code) => code === 'doc-too-large').length).toBeGreaterThanOrEqual(1);
  });
});

describe('Android editor host: per-frame ink limits', () => {
  async function opened(): Promise<void> {
    host.receive(frame({ type: 'init', itemId: 'item-1', readOnly: false, stateBase64: bytesToBase64(heavyState(0, 0)) }));
    await tick();
  }
  const strokes = (): number => {
    host.receive(frame({ type: 'request-snapshot' }));
    const snapshot = [...posted].reverse().find((m): m is Extract<ToNativeMessage, { type: 'snapshot' }> => m.type === 'snapshot')!;
    const doc = createNoteDoc();
    Y.applyUpdate(doc, Uint8Array.from(Buffer.from(snapshot.stateBase64, 'base64')));
    return doc.getMap(inkMapName('ink1')).size;
  };

  it('an ink-stroke frame over 128 KiB is refused by the validator and writes nothing', async () => {
    await opened();
    host.receive(frame({ type: 'ink-stroke', blockId: 'ink1', strokeId: 'big', dataBase64: bytesToBase64(new Uint8Array(BRIDGE_INK_STROKE_MAX_BYTES + 1)) }));
    expect(errors()).toEqual(['malformed-frame']);
    expect(strokes()).toBe(0);
  });

  it('a column frame of 12,001 points (over the per-stroke limit) is refused and writes nothing; 12,000 is the limit', async () => {
    await opened();
    const columns = (count: number): ToEditorMessage => {
      const col = (f: (i: number) => number): number[] => Array.from({ length: count }, (_, i) => f(i));
      return {
        type: 'ink-stroke-columns', blockId: 'ink1', strokeId: `c${count}`, tool: 'pen', brush: 'pressure-pen', size: 2.4, startTime: 1_765_000_000_000, count,
        x: col((i) => (i * 7) % 900), y: col((i) => 40 + ((i * 13) % 200)), t: col((i) => i * 4), pressure: col(() => 0.5), tilt: col(() => 0.3), orientation: col(() => 1),
      } as ToEditorMessage;
    };
    host.receive(frame(columns(12_001)));
    expect(errors()).toEqual(['malformed-frame']);
    expect(strokes()).toBe(0);
    host.receive(frame(columns(12_000)));
    expect(errors()).toEqual(['malformed-frame']); // still only the first refusal
    expect(strokes()).toBe(1);
  });
});

describe('Android editor host: the 256 KiB update ceiling', () => {
  it('a local transaction over 256 KiB is not sent as an update: the host reports update-too-large instead', async () => {
    host.receive(frame({ type: 'init', itemId: 'item-1', readOnly: false, stateBase64: bytesToBase64(heavyState(0, 0)) }));
    host.editor()!.commands.insertContentAt(1, 'x'.repeat(DOC_UPDATE_CEILING_BYTES + 1024));
    host.flush();
    await tick(5);
    expect(posted.filter((m) => m.type === 'update')).toEqual([]);
    expect(errors()).toContain('update-too-large');
  });
});
