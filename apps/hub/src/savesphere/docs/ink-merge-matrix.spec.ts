import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  captureUpdates, collectBlocks, blockIdOf, contentFragment, createNoteDoc, currentStrokeHash, inkMapName, inkMapNames, isRecordStale, readRecord, recognitionMapNames, staleContainers, writeRecord,
} from '@dude-devtools/savesphere-doc';
import { InkStore, translation } from '@dude-devtools/savesphere-ink';
import type { PlacedStroke } from '@dude-devtools/savesphere-ink';
import type { InkRecognitionRecord } from '@dude-devtools/savesphere';
import { blocksOf, docFixture } from './doc-test-helpers.js';
import type { DocFixture } from './doc-test-helpers.js';

/**
 * The Hub web leg of the offline additive-merge matrix for ink (32-SS4, Milestone 975). The Hub is the third replica: the real document store, its materializer and its Hub-authored (`hub-repair`) updates,
 * driven by two client replicas. The two clients are plain `Y.Doc`s here, labelled by what they stand for: `agent` is the desktop replica and `android` the Android WebView document (their own paths are
 * covered in `packages/savesphere-doc`, `packages/savesphere-editor` and `apps/web`). Every scenario is delivered in every order of its events, each on a fresh Hub, and must end in the same document.
 */
const fixtures: DocFixture[] = [];
const make = (): DocFixture => {
  const f = docFixture();
  fixtures.push(f);
  return f;
};
afterEach(() => { for (const f of fixtures.splice(0)) f.close(); });

const CLIENT = { agent: 1101, android: 2202 } as const;

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  return items.flatMap((item, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]));
}

const stroke = (id: string, x = 10, y = 10, n = 10): PlacedStroke => ({
  id, tool: 'pen', brush: 'pressure-pen', size: 2.4, color: 'auto', startTime: 1000,
  points: Array.from({ length: n }, (_, i) => ({ x: x + i * 6, y: y + Math.sin(i / 2) * 8, t: i * 8, pressure: 0.5, tilt: 0.7, orientation: 3.9 })),
});
const inkEl = (id: string): Y.XmlElement => {
  const el = new Y.XmlElement('inkBlock');
  el.setAttribute('blockId', id);
  el.setAttribute('height', '240' as never);
  el.setAttribute('paper', 'none');
  return el;
};
const para = (id: string, text: string): Y.XmlElement => {
  const p = new Y.XmlElement('paragraph');
  p.setAttribute('blockId', id);
  const t = new Y.XmlText();
  p.insert(0, [t]);
  t.insert(0, text);
  return p;
};

/** The updates that build the base note (paragraph, ink block with s1 to s3, paragraph), numbered by one writer. */
function baseUpdates(): Uint8Array[] {
  const doc = createNoteDoc();
  doc.clientID = 7;
  return captureUpdates(doc, () => {
    contentFragment(doc).insert(0, [para('p1', 'before'), inkEl('ink1'), para('p2', 'after')]);
    new InkStore(doc, { container: inkMapName('ink1') }).addMany([stroke('s1', 10, 10), stroke('s2', 10, 50), stroke('s3', 10, 90)]);
  });
}
const BASE = baseUpdates();
const BASE_STATE = ((): Uint8Array => {
  const doc = createNoteDoc();
  for (const u of BASE) Y.applyUpdate(doc, u);
  return Y.encodeStateAsUpdate(doc);
})();

/** A client replica of the base with a fixed client ID, and the updates its edits emit. */
function client(role: keyof typeof CLIENT): { doc: Y.Doc; edit(run: (doc: Y.Doc) => void): Uint8Array[] } {
  const doc = createNoteDoc();
  doc.clientID = CLIENT[role];
  Y.applyUpdate(doc, BASE_STATE);
  return { doc, edit: (run) => captureUpdates(doc, () => run(doc)) };
}

const hubDoc = (f: DocFixture, id: string): Y.Doc => {
  const doc = createNoteDoc();
  Y.applyUpdate(doc, f.store.getState(id).state);
  return doc;
};
const blockIds = (doc: Y.Doc): string[] => collectBlocks(contentFragment(doc)).map((b) => blockIdOf(b.element) ?? '');
const strokeIds = (doc: Y.Doc, blockId: string): string[] => [...doc.getMap(inkMapName(blockId)).keys()].sort();
const store = (doc: Y.Doc, blockId = 'ink1'): InkStore => new InkStore(doc, { container: inkMapName(blockId) });

/** Order-independent shape of a document (no state vector: the Hub's own repair updates differ by order). */
function canon(doc: Y.Doc): unknown {
  const ink: Record<string, unknown> = {};
  for (const name of inkMapNames(doc)) {
    const snapshot = store(doc, name.slice('ink:'.length)).snapshot();
    if (Object.keys(snapshot).length > 0) ink[name] = snapshot;
  }
  const records: Record<string, unknown> = {};
  for (const name of recognitionMapNames(doc)) {
    const json = doc.getMap(name).toJSON();
    if (Object.keys(json).length > 0) records[name] = json;
  }
  return { content: contentFragment(doc).toString(), ink, records };
}

interface Event {
  name: string;
  run(f: DocFixture, id: string): void;
}

/** Deliver the events in every order, each on a fresh Hub with the base loaded; `finish` runs after the last event; every order must end in the same document. */
function inEveryOrder(events: readonly Event[], finish: (f: DocFixture, id: string) => void = (f, id) => void f.store.materializer.run(id)): { f: DocFixture; id: string; doc: Y.Doc } {
  let first: { f: DocFixture; id: string; doc: Y.Doc } | undefined;
  let expected: unknown;
  for (const order of permutations(events)) {
    const f = make();
    const id = f.note('a');
    for (const u of BASE) f.store.applyUpdate(id, u, 'base');
    for (const event of order) event.run(f, id);
    finish(f, id);
    const doc = hubDoc(f, id);
    if (first === undefined) {
      first = { f, id, doc };
      expected = canon(doc);
    } else expect(canon(doc), order.map((e) => e.name).join(' > ')).toEqual(expected);
    // a replica that pulls the Hub's log from 0 holds exactly the Hub's document
    const pulled = createNoteDoc();
    for (const u of f.store.pullUpdates(id, 0, 10_000).updates) Y.applyUpdate(pulled, u.update);
    expect(canon(pulled), `pull ${order.map((e) => e.name).join(' > ')}`).toEqual(canon(doc));
  }
  return first!;
}

const push = (f: DocFixture, id: string, updates: readonly Uint8Array[], device: string): void => {
  for (const u of updates) f.store.applyUpdate(id, u, device);
};

describe('Hub ink merge matrix: strokes', () => {
  it('an agent add, an android erase plus recolour, and a Hub-authored add arrive in every order: the union minus the erased stroke, recoloured', () => {
    const agent = client('agent').edit((d) => store(d).addMany([stroke('a1', 100, 10), stroke('a2', 100, 30)]));
    const android = client('android').edit((d) => {
      store(d).erase(['s1']);
      store(d).recolour(['s2'], '#ff0000');
    });
    const { doc } = inEveryOrder([
      { name: 'agent', run: (f, id) => push(f, id, agent, 'dev-agent') },
      { name: 'android', run: (f, id) => push(f, id, android, 'dev-android') },
      { name: 'hub', run: (f, id) => void f.store.hubEdit(id, (d) => store(d).add(stroke('h1', 300, 10))) },
    ]);
    expect(strokeIds(doc, 'ink1')).toEqual(['a1', 'a2', 'h1', 's2', 's3']);
    expect(store(doc).snapshot()['s2']!.c).toBe('#ff0000');
  });

  it('erase against recolour and move: the erase wins in every arrival order and a replayed update never brings the stroke back', () => {
    const agent = client('agent').edit((d) => store(d).erase(['s1']));
    const android = client('android').edit((d) => {
      store(d).recolour(['s1'], '#00ff00');
      store(d).transform(['s1', 's3'], translation(5, 5));
    });
    const { f, id, doc } = inEveryOrder([
      { name: 'agent', run: (g, i) => push(g, i, agent, 'dev-agent') },
      { name: 'android', run: (g, i) => push(g, i, android, 'dev-android') },
    ]);
    expect(strokeIds(doc, 'ink1')).toEqual(['s2', 's3']);
    expect(store(doc).snapshot()['s3']!.x).toEqual([5, 5]);
    // replays are duplicates: no number is consumed and the state is unchanged
    const seq = f.store.getState(id).seq;
    for (const u of [...agent, ...android]) expect(f.store.applyUpdate(id, u, 'dev-android').duplicate).toBe(true);
    expect(f.store.getState(id).seq).toBe(seq);
  });

  it('two partial erases of the same stroke keep the pieces of both and the stroke is gone, in every order', () => {
    const agent = client('agent').edit((d) => store(d).partialErase('s1', [stroke('pa1', 10, 10, 4), stroke('pa2', 40, 10, 4)]));
    const android = client('android').edit((d) => store(d).partialErase('s1', [stroke('pb1', 10, 10, 4)]));
    const { doc } = inEveryOrder([
      { name: 'agent', run: (f, id) => push(f, id, agent, 'dev-agent') },
      { name: 'android', run: (f, id) => push(f, id, android, 'dev-android') },
    ]);
    expect(strokeIds(doc, 'ink1')).toEqual(['pa1', 'pa2', 'pb1', 's2', 's3']);
  });
});

describe('Hub ink merge matrix: delete the block against add a stroke', () => {
  it('delete, late stroke and a materializer pass in every order: the block is gone, the orphan strokes are collected by a hub-repair update, the passages follow', () => {
    const agent = client('agent').edit((d) => contentFragment(d).delete(1, 1));
    const android = client('android').edit((d) => store(d).add(stroke('late1', 50, 50)));
    const { f, id, doc } = inEveryOrder([
      { name: 'delete', run: (g, i) => push(g, i, agent, 'dev-agent') },
      { name: 'late-stroke', run: (g, i) => push(g, i, android, 'dev-android') },
      { name: 'materialize', run: (g, i) => void g.store.materializer.run(i) },
    ]);
    expect(blockIds(doc)).toEqual(['p1', 'p2']);
    expect(strokeIds(doc, 'ink1')).toEqual([]);
    expect(blocksOf(f.db, id).map((b) => b.kind)).toEqual(['paragraph', 'paragraph']);
    // at least one Hub-authored update did the collecting
    const repairs = f.db.prepare("SELECT COUNT(*) AS n FROM doc_updates WHERE item_id = ? AND origin = 'hub-repair'").get(id) as { n: number };
    expect(repairs.n).toBeGreaterThanOrEqual(1);
  });

  it('a stroke arriving AFTER the repair does not bring the block back: the next pass collects it again, and a replica that pulls the log agrees', () => {
    const f = make();
    const id = f.note('a');
    for (const u of BASE) f.store.applyUpdate(id, u, 'base');
    const agent = client('agent');
    const android = client('android');
    const deletion = agent.edit((d) => contentFragment(d).delete(1, 1));
    const before = android.edit((d) => store(d).add(stroke('late1', 50, 50)));
    const afterRepair = android.edit((d) => store(d).add(stroke('late2', 70, 70)));

    push(f, id, deletion, 'dev-agent');
    push(f, id, before, 'dev-android');
    f.store.materializer.run(id); // repair #1
    expect(strokeIds(hubDoc(f, id), 'ink1')).toEqual([]);
    const seqAfterFirstRepair = f.store.getState(id).seq;
    push(f, id, afterRepair, 'dev-android'); // the late update refers to a stroke map entry the repair already deleted siblings of
    const withLate = hubDoc(f, id);
    expect(blockIds(withLate)).toEqual(['p1', 'p2']);
    expect(strokeIds(withLate, 'ink1')).toEqual(['late2']); // an orphan again, until the next pass
    f.store.materializer.run(id); // repair #2
    const doc = hubDoc(f, id);
    expect(blockIds(doc)).toEqual(['p1', 'p2']);
    expect(strokeIds(doc, 'ink1')).toEqual([]);
    expect(f.store.getState(id).seq).toBeGreaterThan(seqAfterFirstRepair);
    // a third pass finds nothing: no new update
    const settled = f.store.getState(id).seq;
    f.store.materializer.run(id);
    expect(f.store.getState(id).seq).toBe(settled);
    // the android replica that drew `late2` offline receives the Hub's log and ends in the Hub's state, block still deleted
    for (const u of f.store.pullUpdates(id, 0, 10_000).updates) Y.applyUpdate(android.doc, u.update);
    expect(canon(android.doc)).toEqual(canon(doc));
    expect(blockIds(android.doc)).toEqual(['p1', 'p2']);
  });
});

describe('Hub ink merge matrix: recognition records', () => {
  const record = (doc: Y.Doc, text: string, source: InkRecognitionRecord['source'], engine: string): InkRecognitionRecord => ({
    lines: [{ text, strokeIds: ['s1', 's2', 's3'] }], engine, engineVersion: '1', language: 'en', strokeHash: currentStrokeHash(doc, 'ink1'), recognizedAt: 1_700_000_000_000, source,
  });

  it('a device record concurrent with a Hub record: the Hub and a replica that pulls its log agree on one record (one line, never mixed), and the passage is indexed once', () => {
    const f = make();
    const id = f.note('a');
    for (const u of BASE) f.store.applyUpdate(id, u, 'base');
    const agent = client('agent');
    const device = agent.edit((d) => void writeRecord(d, 'ink1', record(d, 'device text', 'device', 'device-engine')));
    // the Hub recognizes before it has seen the device's record: concurrent writes
    const hub = f.store.hubEdit(id, (d) => writeRecord(d, 'ink1', record(d, 'hub text', 'hub', 'hub-engine'), 'hub-origin'));
    expect(hub.result).toBe('written');
    expect(hub.seq).not.toBeNull();
    push(f, id, device, 'dev-agent');
    f.store.materializer.run(id);

    const doc = hubDoc(f, id);
    const merged = readRecord(doc, 'ink1')!;
    expect(merged.lines).toHaveLength(1);
    expect(['device text', 'hub text']).toContain(merged.lines[0]!.text);
    expect(merged.source).toBe(merged.lines[0]!.text === 'hub text' ? 'hub' : 'device');
    expect(blocksOf(f.db, id).filter((b) => b.kind === 'ink').map((b) => b.text)).toEqual([merged.lines[0]!.text]);
    // the device replica, given the Hub's log, ends in the same record
    for (const u of f.store.pullUpdates(id, 0, 10_000).updates) Y.applyUpdate(agent.doc, u.update);
    expect(readRecord(agent.doc, 'ink1')).toEqual(merged);
    expect(canon(agent.doc)).toEqual(canon(doc));
    expect(isRecordStale(doc, 'ink1')).toBe(false);
  });

  it('a Hub record written after it saw the device record replaces it (a causal write, no tie to break)', () => {
    const f = make();
    const id = f.note('a');
    for (const u of BASE) f.store.applyUpdate(id, u, 'base');
    const agent = client('agent');
    push(f, id, agent.edit((d) => void writeRecord(d, 'ink1', record(d, 'device text', 'device', 'device-engine'))), 'dev-agent');
    f.store.hubEdit(id, (d) => writeRecord(d, 'ink1', record(d, 'hub text', 'hub', 'hub-engine'), 'hub-origin'));
    expect(readRecord(hubDoc(f, id), 'ink1')).toMatchObject({ source: 'hub', lines: [{ text: 'hub text' }] });
  });

  it('strokes drawn on another replica while the Hub recognized: the record is stale afterwards, the Hub refuses to cover them with old text, and the stale text stays indexed', () => {
    const f = make();
    const id = f.note('a');
    for (const u of BASE) f.store.applyUpdate(id, u, 'base');
    const hubRecognized = f.store.hubEdit(id, (d) => writeRecord(d, 'ink1', record(d, 'hub text', 'hub', 'hub-engine'), 'hub-origin'));
    expect(hubRecognized.result).toBe('written');
    const android = client('android');
    const added = android.edit((d) => store(d).add(stroke('b1', 200, 10)));
    push(f, id, added, 'dev-android');
    f.store.materializer.run(id);
    const doc = hubDoc(f, id);
    expect(isRecordStale(doc, 'ink1')).toBe(true);
    expect(staleContainers(doc).map((c) => c.blockId)).toEqual(['ink1']);
    expect(blocksOf(f.db, id).filter((b) => b.kind === 'ink').map((b) => b.text)).toEqual(['hub text']);
    // a late engine result computed for the OLD stroke set is refused by writeRecord and stores nothing
    const seq = f.store.getState(id).seq;
    const late = f.store.hubEdit(id, (d) => writeRecord(d, 'ink1', { ...record(d, 'too late', 'hub', 'hub-engine'), strokeHash: currentStrokeHash(android.doc, 'ink1').replace(/.$/, '0') }, 'hub-origin'));
    expect(late.result).toBe('stale-input');
    expect(late.seq).toBeNull();
    expect(f.store.getState(id).seq).toBe(seq);
  });
});

describe('Hub ink merge matrix: text edit against an ink block insert', () => {
  it('a text edit, a new paragraph and an ink block with a stroke, all at the same position, arrive in every order and give one document', () => {
    const agent = client('agent').edit((d) => {
      ((contentFragment(d).toArray()[0] as Y.XmlElement).get(0) as Y.XmlText).insert(6, ' typed');
      contentFragment(d).insert(1, [para('agentP', 'typed at the same spot')]);
    });
    const android = client('android').edit((d) => {
      contentFragment(d).insert(1, [inkEl('inkAndroid')]);
      store(d, 'inkAndroid').add(stroke('an1', 20, 20));
    });
    const { f, id, doc } = inEveryOrder([
      { name: 'agent', run: (g, i) => push(g, i, agent, 'dev-agent') },
      { name: 'android', run: (g, i) => push(g, i, android, 'dev-android') },
      // the Hub's own edit is elsewhere (the end of the last paragraph): the order of two concurrent inserts at ONE position depends on the writers' client IDs, and the Hub's differs per run
      { name: 'hub', run: (g, i) => void g.store.hubEdit(i, (d) => { (((contentFragment(d).toArray().at(-1) as Y.XmlElement).get(0)) as Y.XmlText).insert(5, ' by hub'); }) },
    ]);
    const ids = blockIds(doc);
    expect(ids.slice().sort()).toEqual(['agentP', 'ink1', 'inkAndroid', 'p1', 'p2']);
    expect(ids[0]).toBe('p1');
    expect(ids[ids.length - 1]).toBe('p2');
    expect(strokeIds(doc, 'inkAndroid')).toEqual(['an1']);
    expect(strokeIds(doc, 'ink1')).toEqual(['s1', 's2', 's3']);
    expect(contentFragment(doc).toString()).toContain('before typed');
    expect(contentFragment(doc).toString()).toContain('after by hub');
    // nothing was orphaned: the only Hub-authored update is the explicit edit
    const repairs = f.db.prepare("SELECT COUNT(*) AS n FROM doc_updates WHERE item_id = ? AND origin = 'hub-repair'").get(id) as { n: number };
    expect(repairs.n).toBe(1);
    expect(blocksOf(f.db, id).map((b) => b.block_id)).toEqual(expect.arrayContaining(['p1', 'agentP', 'p2']));
  });
});
