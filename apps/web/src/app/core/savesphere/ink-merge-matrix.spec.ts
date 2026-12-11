import * as Y from 'yjs';
import { describe, expect, it, vi } from 'vitest';
import {
  collectBlocks, blockIdOf, collectOrphanedInk, contentFragment, createNoteDoc, currentStrokeHash, extractFromDoc, inkMapName, inkMapNames, isRecordStale, readRecord, recognitionMapNames, updateFromBase64, updateToBase64, writeRecord,
} from '@dude-devtools/savesphere-doc';
import { InkStore, translation } from '@dude-devtools/savesphere-ink';
import type { PlacedStroke } from '@dude-devtools/savesphere-ink';
import type { SaveSphereLocalDoc } from '@dude-devtools/contracts';
import { ReplicaDocApplier, REPLICA_SESSION_ORIGIN, type ReplicaDocIo } from './replica-doc-applier';

/**
 * The desktop Agent replica leg of the offline additive-merge matrix for ink (32-SS4, Milestone 975, PD-219, PD-223, PD-224). The replica applier is the real one: the Agent's stored bytes in, the Hub's updates
 * applied by `syncRemote` under the remote origin, local edits arriving as session frames and appended with their derived passages. The Android document and the Hub are plain `Y.Doc`s whose updates the stored log
 * carries in. Every scenario is delivered in every order of its three events and must end in the same document, which the applier never re-sends (only local edits are appended).
 */
const SAVE = { itemId: 'n1', state: 'locally-saved' as const, outstanding: 1, conflict: false, error: null };
const ok = <T>(result: T) => Promise.resolve({ ok: true as const, result });

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  return items.flatMap((item, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]));
}

const stroke = (id: string, x = 10, y = 10, n = 10): PlacedStroke => ({
  id, tool: 'pen', brush: 'pressure-pen', size: 2.4, color: 'auto', startTime: 1000,
  points: Array.from({ length: n }, (_, i) => ({ x: x + i * 6, y: y + Math.sin(i / 2) * 8, t: i * 8, pressure: 0.5, tilt: 0.7, orientation: 3.9 })),
});
const node = (name: string, blockId: string, text?: string): Y.XmlElement => {
  const el = new Y.XmlElement(name);
  el.setAttribute('blockId', blockId);
  if (text !== undefined) {
    const t = new Y.XmlText();
    el.insert(0, [t]);
    t.insert(0, text);
  }
  return el;
};

function baseDoc(): Y.Doc {
  const doc = createNoteDoc();
  doc.clientID = 7;
  contentFragment(doc).insert(0, [node('paragraph', 'p1', 'before'), node('inkBlock', 'ink1'), node('paragraph', 'p2', 'after')]);
  new InkStore(doc, { container: inkMapName('ink1') }).addMany([stroke('s1', 10, 10), stroke('s2', 10, 50), stroke('s3', 10, 90)]);
  return doc;
}
const BASE = Y.encodeStateAsUpdate(baseDoc());

function fork(clientID: number): Y.Doc {
  const doc = createNoteDoc();
  doc.clientID = clientID;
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
const store = (doc: Y.Doc, block = 'ink1'): InkStore => new InkStore(doc, { container: inkMapName(block) });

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
  return { content: contentFragment(doc).toString(), ink, records };
}
const blockIds = (doc: Y.Doc): string[] => collectBlocks(contentFragment(doc)).map((b) => blockIdOf(b.element) ?? '');
const strokeIds = (doc: Y.Doc, block = 'ink1'): string[] => [...doc.getMap(inkMapName(block)).keys()].sort();

/** The replica's stored log, which the Agent fills from the Hub (the stored updates are the Hub's numbered log). */
function makeIo() {
  const stored: SaveSphereLocalDoc = { itemId: 'n1', snapshot: updateToBase64(BASE), updates: [], pending: [], baseSeq: 0, lastSeq: 0 };
  const appended: Array<{ itemId: string; update: string; derived?: { passages: Array<{ blockId: string; kind: string; text: string }>; links: unknown[] } }> = [];
  const io = {
    readDoc: vi.fn(() => ok(structuredClone(stored))),
    appendDocUpdate: vi.fn((params: (typeof appended)[number]) => { appended.push(params); return ok({ opId: `op${appended.length}`, duplicate: false, save: SAVE }); }),
    setDerived: vi.fn((_params: { itemId: string; derived: { passages: Array<{ text: string }>; links: unknown[] } }) => ok({ ok: true as const })),
    getItem: vi.fn(() => ok(null)),
    getSaveStates: vi.fn(() => ok([SAVE])),
    listStaleDerived: vi.fn(() => ok({ itemIds: [] as string[] })),
  };
  const deliver = (updates: readonly Uint8Array[]): void => {
    for (const u of updates) stored.updates.push({ seq: stored.updates.length + 1, update: updateToBase64(u) });
    stored.lastSeq = stored.updates.length;
  };
  return { io: io as unknown as ReplicaDocIo & typeof io, appended, deliver };
}

interface Event {
  name: string;
  run(applier: ReplicaDocApplier, deliver: (updates: readonly Uint8Array[]) => void): Promise<void>;
}

/** Each order on a fresh applier opened on the base; every order must give the same document, and the applier must append exactly its own (agent) edits. */
async function inEveryOrder(events: readonly Event[], check: (applier: ReplicaDocApplier, appended: ReturnType<typeof makeIo>['appended']) => void): Promise<Y.Doc> {
  let first: Y.Doc | undefined;
  let expected: unknown;
  for (const order of permutations(events)) {
    const { io, appended, deliver } = makeIo();
    const applier = await ReplicaDocApplier.open(io, 'n1', { repair: false });
    for (const event of order) await event.run(applier, deliver);
    await applier.idle();
    const label = order.map((e) => e.name).join(' > ');
    if (first === undefined) {
      first = createNoteDoc();
      Y.applyUpdate(first, Y.encodeStateAsUpdate(applier.doc));
      expected = canon(first);
    } else expect(canon(applier.doc), label).toEqual(expected);
    check(applier, appended);
    applier.dispose();
  }
  return first!;
}

const sessionEvent = (name: string, updates: readonly Uint8Array[]): Event => ({
  name,
  run: async (applier) => {
    for (const u of updates) expect(await applier.applyFromSession(u)).toMatchObject({ ok: true });
  },
});
const hubEvent = (name: string, updates: readonly Uint8Array[]): Event => ({
  name,
  run: async (applier, deliver) => {
    deliver(updates);
    await applier.syncRemote();
  },
});

describe('desktop Agent replica: ink merge matrix', () => {
  it('a local add and erase (the Agent), a recolour and a move (Android, delivered with the Hub log) and a Hub re-recognition arrive in every order: one document, only the local edits appended', async () => {
    const agentDoc = fork(1101);
    const agent = capture(agentDoc, () => {
      store(agentDoc).addMany([stroke('a1', 100, 10), stroke('a2', 100, 30)]);
      store(agentDoc).erase(['s1']);
    });
    const androidDoc = fork(2202);
    const android = capture(androidDoc, () => {
      store(androidDoc).recolour(['s1', 's2'], '#ff0000');
      store(androidDoc).transform(['s1', 's3'], translation(5, 5));
      store(androidDoc).add(stroke('b1', 200, 10));
    });
    const hubDoc = fork(3303);
    const hub = capture(hubDoc, () => {
      expect(writeRecord(hubDoc, 'ink1', {
        lines: [{ text: 'hub handwriting', strokeIds: ['s1', 's2', 's3'] }], engine: 'hub-engine', engineVersion: '1', language: 'en',
        strokeHash: currentStrokeHash(hubDoc, 'ink1'), recognizedAt: 1_700_000_000_000, source: 'hub',
      }, 'hub-origin')).toBe('written');
    });

    const merged = await inEveryOrder(
      [sessionEvent('agent', agent), hubEvent('android', android), hubEvent('hub', hub)],
      (applier, appended) => {
        // only the Agent's own edits went to the replica (one append per local transaction); the Hub's and Android's updates were applied, never re-sent
        expect(appended).toHaveLength(agent.length);
        // replaying what was appended on the base gives exactly the Agent's own edits: its strokes added, s1 erased, nothing of Android's or the Hub's
        const replay = fork(9);
        for (const sent of appended) Y.applyUpdate(replay, updateFromBase64(sent.update));
        expect(strokeIds(replay)).toEqual(['a1', 'a2', 's2', 's3']);
        expect(readRecord(replay, 'ink1')).toBeUndefined();
        expect(blockIds(applier.doc)).toEqual(['p1', 'ink1', 'p2']);
      },
    );
    expect(strokeIds(merged)).toEqual(['a1', 'a2', 'b1', 's2', 's3']);
    const snap = store(merged).snapshot();
    expect(snap['s2']!.c).toBe('#ff0000');
    expect(snap['s3']!.x).toEqual([5, 5]);
    expect(readRecord(merged, 'ink1')!.lines[0]!.text).toBe('hub handwriting');
    // b1 was added while the record described three strokes: stale, and still indexed
    expect(isRecordStale(merged, 'ink1')).toBe(true);
    expect(extractFromDoc(merged).passages.map((p) => [p.fieldKind, p.text])).toEqual([['paragraph', 'before'], ['ink', 'hub handwriting'], ['paragraph', 'after']]);
  });

  it('a block deleted by the Agent against a stroke from Android, with the Hub collecting the orphans: the block stays deleted whichever arrives first, and the derived data drops the ink passage', async () => {
    const agentDoc = fork(1101);
    const agent = capture(agentDoc, () => contentFragment(agentDoc).delete(1, 1));
    const androidDoc = fork(2202);
    const android = capture(androidDoc, () => store(androidDoc).add(stroke('late1', 50, 50)));
    // the Hub saw both, collected the orphan strokes, and then Android's second late stroke arrives after the repair
    const hubDoc = fork(3303);
    Y.applyUpdate(hubDoc, Y.mergeUpdates(agent));
    Y.applyUpdate(hubDoc, Y.mergeUpdates(android));
    const repair = capture(hubDoc, () => expect(collectOrphanedInk(hubDoc, 'hub-repair')).toHaveLength(1));
    const afterRepair = capture(androidDoc, () => store(androidDoc).add(stroke('late2', 70, 70)));

    const merged = await inEveryOrder(
      [sessionEvent('agent-delete', agent), hubEvent('android-late', android), hubEvent('hub-repair-then-late', [...repair, ...afterRepair])],
      (applier) => {
        expect(blockIds(applier.doc)).toEqual(['p1', 'p2']);
      },
    );
    expect(blockIds(merged)).toEqual(['p1', 'p2']);
    // `late2` arrived after the repair: an orphan again (the Hub's next pass collects it), the block never returns
    expect(strokeIds(merged)).toEqual(['late2']);
    expect(extractFromDoc(merged).passages.map((p) => p.fieldKind)).toEqual(['paragraph', 'paragraph']);
    // the next Hub pass collects it and the Agent, given that repair, ends with nothing left
    const hubAgain = fork(3303);
    Y.applyUpdate(hubAgain, Y.encodeStateAsUpdate(merged));
    const second = capture(hubAgain, () => collectOrphanedInk(hubAgain, 'hub-repair'));
    const { io, deliver } = makeIo();
    const applier = await ReplicaDocApplier.open(io, 'n1', { repair: false });
    deliver([...agent, ...android, ...repair, ...afterRepair, ...second]);
    await applier.syncRemote();
    expect(strokeIds(applier.doc)).toEqual([]);
    expect(blockIds(applier.doc)).toEqual(['p1', 'p2']);
    expect(io.appendDocUpdate).not.toHaveBeenCalled();
    applier.dispose();
  });

  it('a stroke written by the editor session while the Hub log moves under it: the session frame is appended once with the ink passage derived, and a duplicate frame is not appended again', async () => {
    const { io, appended, deliver } = makeIo();
    const applier = await ReplicaDocApplier.open(io, 'n1', { repair: false });
    const hubDoc = fork(3303);
    deliver(capture(hubDoc, () => writeRecord(hubDoc, 'ink1', {
      lines: [{ text: 'from the hub', strokeIds: ['s1'] }], engine: 'hub-engine', engineVersion: '1', language: 'en', strokeHash: currentStrokeHash(hubDoc, 'ink1'), recognizedAt: 5, source: 'hub',
    }, 'hub-origin')));
    expect(await applier.syncRemote()).toBe(true);
    const editorDoc = fork(1101);
    Y.applyUpdate(editorDoc, Y.encodeStateAsUpdate(applier.doc));
    const [frame] = capture(editorDoc, () => store(editorDoc).add(stroke('mine', 120, 120)));
    expect(await applier.applyFromSession(frame!)).toEqual({ ok: true, duplicate: false });
    expect(await applier.applyFromSession(frame!)).toEqual({ ok: true, duplicate: true });
    expect(appended).toHaveLength(1);
    expect(appended[0]!.derived!.passages.filter((p) => p.kind === 'ink')).toEqual([{ blockId: 'ink1', kind: 'ink', text: 'from the hub' }]);
    expect(REPLICA_SESSION_ORIGIN).toBeDefined();
    expect(strokeIds(applier.doc)).toEqual(['mine', 's1', 's2', 's3']);
    applier.dispose();
  });
});
