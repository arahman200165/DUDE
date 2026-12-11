import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { InkStore, translation } from '@dude-devtools/savesphere-ink';
import type { InkRecognitionRecord } from '@dude-devtools/savesphere';
import { META_FIELD, collectBlocks, blockIdOf, contentFragment, createNoteDoc, inkMapName } from './doc.js';
import { findDuplicateBlockIds } from './block-ids.js';
import { collectOrphanedInk, inkMapNames, orphanedInkMaps, recognitionMapNames } from './ink.js';
import { currentStrokeHash, isRecordStale, readRecord, recognitionInputOf, staleContainers, writeRecord } from './ink-recognition.js';
import { extractFromDoc } from './extract.js';
import { imageNode, inkBlockNode, paragraph, penStroke } from './__fixtures__/note-builder.js';

/**
 * The offline additive-merge matrix for ink (32-SS4, Milestone 975, PD-219, PD-223, PD-224). Three independent replicas edit the same note while apart, then exchange updates in every
 * order; every order must give the same state on every replica.
 *
 *  - `agent`   the desktop replica: a `Y.Doc` that the replica applier feeds with the Hub's updates under a remote origin and that appends local edits (modelled here as a plain `Y.Doc`; the
 *              applier's own path is exercised in `apps/web/.../ink-merge-matrix.spec.ts`).
 *  - `android` the Android WebView document (a pure `Y.Doc` replica here; the real editor host is driven in `packages/savesphere-editor/src/ink-merge-matrix.spec.ts`).
 *  - `hub`     the Hub's merged document (the real doc store is driven in `apps/hub/src/savesphere/docs/ink-merge-matrix.spec.ts`).
 */
type Role = 'agent' | 'android' | 'hub';
const ROLES: readonly Role[] = ['agent', 'android', 'hub'];
/** Distinct, fixed client IDs, so a tie between concurrent writers resolves the same way on every run. */
const CLIENT: Record<Role, number> = { agent: 1101, android: 2202, hub: 3303 };
const BASE_CLIENT = 7;

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  return items.flatMap((item, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]));
}

/** Deterministic Fisher-Yates so shuffled delivery is reproducible. */
function shuffled<T>(items: readonly T[], seed: number): T[] {
  const out = [...items];
  let s = seed >>> 0;
  for (let i = out.length - 1; i > 0; i--) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    const j = s % (i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

function replicaOf(base: Uint8Array, role: Role): Y.Doc {
  const doc = createNoteDoc();
  doc.clientID = CLIENT[role];
  Y.applyUpdate(doc, base);
  return doc;
}

/** The base note: text, an ink block with three strokes, text, and a recognition-free state. */
function baseNote(): Y.Doc {
  const doc = createNoteDoc();
  doc.clientID = BASE_CLIENT;
  contentFragment(doc).insert(0, [paragraph('before', 'p1'), inkBlockNode('ink1'), paragraph('after', 'p2')]);
  const store = new InkStore(doc, { container: inkMapName('ink1') });
  store.addMany([penStroke('s1', 10, 10), penStroke('s2', 10, 50), penStroke('s3', 10, 90)]);
  return doc;
}
const encoded = (doc: Y.Doc): Uint8Array => Y.encodeStateAsUpdate(doc);
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

/** The order-independent shape of a document: content, meta, every non-empty ink map, every recognition record and the state vector. */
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

type Bundles = Record<Role, Uint8Array[]>;

/** Run each replica's offline edits on its own fork of the base and keep every update it emitted. */
function offline(base: Uint8Array, ops: Partial<Record<Role, (doc: Y.Doc) => void>>): { bundles: Bundles; replicas: Record<Role, Y.Doc> } {
  const bundles: Bundles = { agent: [], android: [], hub: [] };
  const replicas = {} as Record<Role, Y.Doc>;
  for (const role of ROLES) {
    const doc = replicaOf(base, role);
    doc.on('update', (u: Uint8Array) => bundles[role].push(u));
    ops[role]?.(doc);
    replicas[role] = doc;
  }
  return { bundles, replicas };
}

/**
 * Deliver the bundles to fresh replicas in every order and every way: each of the six orders of whole bundles on a fresh fork of the base; each replica receiving the other two bundles in both
 * orders after its own edits; one merged update; every update in a shuffled order, with duplicates. All of them must end in the SAME state. Returns that state's document.
 */
function converge(base: Uint8Array, bundles: Bundles, replicas: Record<Role, Y.Doc>): Y.Doc {
  const results: Array<{ label: string; doc: Y.Doc }> = [];
  for (const order of permutations(ROLES)) {
    const doc = replicaOf(base, 'agent');
    for (const role of order) for (const u of bundles[role]) Y.applyUpdate(doc, u);
    results.push({ label: `bundles ${order.join('>')}`, doc });
  }
  for (const own of ROLES) {
    const others = ROLES.filter((r) => r !== own);
    for (const order of permutations(others)) {
      const doc = replicaOf(base, own);
      for (const u of bundles[own]) Y.applyUpdate(doc, u);
      for (const role of order) for (const u of bundles[role]) Y.applyUpdate(doc, u);
      results.push({ label: `${own} receives ${order.join('>')}`, doc });
    }
    // the live replica itself, which really made the edits (rather than re-applying its own updates)
    const live = replicaOf(encoded(replicas[own]), own);
    for (const role of others) for (const u of bundles[role]) Y.applyUpdate(live, u);
    results.push({ label: `${own} live`, doc: live });
  }
  const merged = replicaOf(base, 'hub');
  Y.applyUpdate(merged, Y.mergeUpdates(ROLES.flatMap((r) => bundles[r])));
  results.push({ label: 'one merged update', doc: merged });
  const all = ROLES.flatMap((r) => bundles[r]);
  for (const seed of [1, 2, 3, 4, 5]) {
    const doc = replicaOf(base, 'android');
    for (const u of [...shuffled(all, seed), ...shuffled(all, seed + 100)]) Y.applyUpdate(doc, u); // the second pass is a duplicate delivery of everything
    results.push({ label: `shuffled ${seed}`, doc });
  }
  const expected = canon(results[0]!.doc);
  for (const r of results) expect(canon(r.doc), r.label).toEqual(expected);
  // Nothing is left waiting on a missing struct anywhere.
  for (const r of results) expect(r.doc.store.pendingStructs, `${r.label} pending`).toBeNull();
  return results[0]!.doc;
}

const strokeIds = (doc: Y.Doc, blockId: string): string[] => [...doc.getMap(inkMapName(blockId)).keys()].sort();
const blockIds = (doc: Y.Doc): string[] => collectBlocks(contentFragment(doc)).map((b) => blockIdOf(b.element) ?? '');
const store = (doc: Y.Doc, blockId = 'ink1'): InkStore => new InkStore(doc, { container: inkMapName(blockId) });

describe('ink merge matrix: additive strokes', () => {
  it('all three replicas add strokes to the same ink block offline: the union survives in every order, nothing lost or duplicated', () => {
    const base = encoded(baseNote());
    const { bundles, replicas } = offline(base, {
      agent: (d) => store(d).addMany([penStroke('a1', 100, 10), penStroke('a2', 100, 30)]),
      android: (d) => store(d).add(penStroke('b1', 200, 10)),
      hub: (d) => store(d).addMany([penStroke('c1', 300, 10), penStroke('c2', 300, 30), penStroke('c3', 300, 50)]),
    });
    const merged = converge(base, bundles, replicas);
    expect(strokeIds(merged, 'ink1')).toEqual(['a1', 'a2', 'b1', 'c1', 'c2', 'c3', 's1', 's2', 's3']);
    expect(store(merged).strokes()).toHaveLength(9);
    expect(findDuplicateBlockIds(merged).size).toBe(0);
  });

  it('an added stroke and the same ID added by two replicas converge to one stroke (no duplicate key)', () => {
    const base = encoded(baseNote());
    const { bundles, replicas } = offline(base, {
      agent: (d) => store(d).add(penStroke('same', 10, 10, 8)),
      android: (d) => store(d).add(penStroke('same', 10, 10, 12)),
    });
    const merged = converge(base, bundles, replicas);
    expect(strokeIds(merged, 'ink1').filter((id) => id === 'same')).toEqual(['same']);
    expect(store(merged).strokes().filter((s) => s.id === 'same')).toHaveLength(1);
  });
});

describe('ink merge matrix: erase against recolour and transform', () => {
  it('erase wins over a concurrent recolour and move of the same stroke, the rest of the edits survive, and no later delivery resurrects it', () => {
    const base = encoded(baseNote());
    const { bundles, replicas } = offline(base, {
      agent: (d) => store(d).erase(['s1']),
      android: (d) => {
        store(d).recolour(['s1', 's2'], '#ff0000');
      },
      hub: (d) => {
        store(d).transform(['s1', 's3'], translation(40, 40));
      },
    });
    const merged = converge(base, bundles, replicas);
    expect(strokeIds(merged, 'ink1')).toEqual(['s2', 's3']);
    const snap = store(merged).snapshot();
    expect(snap['s2']!.c).toBe('#ff0000');
    expect(snap['s3']!.x).toEqual([40, 40]);

    // No resurrection loop: replay every update again, twice, in the opposite order, and let each replica "recolour" the erased stroke. The ID stays gone and nothing is emitted.
    const again = replicaOf(encoded(merged), 'agent');
    for (let pass = 0; pass < 2; pass++) for (const role of [...ROLES].reverse()) for (const u of [...bundles[role]].reverse()) Y.applyUpdate(again, u);
    expect(canon(again)).toEqual(canon(merged));
    const emitted: Uint8Array[] = [];
    again.on('update', (u: Uint8Array) => emitted.push(u));
    store(again).recolour(['s1'], '#00ff00');
    store(again).transform(['s1'], translation(1, 1));
    expect(emitted).toHaveLength(0);
    expect(store(again).has('s1')).toBe(false);
  });

  it('two concurrent moves of one stroke are last-writer-wins and every order picks the same winner; a move and a recolour both survive', () => {
    const base = encoded(baseNote());
    const { bundles, replicas } = offline(base, {
      agent: (d) => store(d).transform(['s1'], translation(10, 0)),
      android: (d) => {
        store(d).transform(['s1'], translation(0, 99));
        store(d).recolour(['s2'], '#0000ff');
      },
      hub: (d) => store(d).recolour(['s1'], '#123456'),
    });
    const merged = converge(base, bundles, replicas);
    const snap = store(merged).snapshot();
    expect([[10, 0], [0, 99]]).toContainEqual(snap['s1']!.x);
    expect(snap['s1']!.c).toBe('#123456');
    expect(snap['s2']!.c).toBe('#0000ff');
  });
});

describe('ink merge matrix: concurrent partial erase of the same stroke', () => {
  it('the original is gone, the pieces of both erasers survive (union, new IDs) and an unrelated add is kept', () => {
    const base = encoded(baseNote());
    const piece = (id: string, x: number): ReturnType<typeof penStroke> => penStroke(id, x, 10, 4);
    const { bundles, replicas } = offline(base, {
      agent: (d) => store(d).partialErase('s1', [piece('pa1', 10), piece('pa2', 40)]),
      android: (d) => store(d).partialErase('s1', [piece('pb1', 10)]),
      hub: (d) => store(d).add(penStroke('c1', 300, 10)),
    });
    const merged = converge(base, bundles, replicas);
    expect(strokeIds(merged, 'ink1')).toEqual(['c1', 'pa1', 'pa2', 'pb1', 's2', 's3']);
    expect(store(merged).has('s1')).toBe(false);
  });

  it('a partial erase of a stroke another replica already erased adds nothing', () => {
    const base = encoded(baseNote());
    const { bundles, replicas } = offline(base, {
      agent: (d) => store(d).erase(['s1']),
    });
    const merged = converge(base, bundles, replicas);
    // android learns of the erase first, then tries a partial erase: a no-op, no pieces appear
    const android = replicaOf(encoded(merged), 'android');
    const emitted: Uint8Array[] = [];
    android.on('update', (u: Uint8Array) => emitted.push(u));
    expect(store(android).partialErase('s1', [penStroke('late', 10, 10, 4)])).toEqual([]);
    expect(emitted).toHaveLength(0);
  });
});

describe('ink merge matrix: delete the block against add a stroke', () => {
  const blockIndex = (doc: Y.Doc, id: string): number => blockIds(doc).indexOf(id);

  it('the block is deleted, the late stroke is an orphan, the Hub repair collects it, and a stroke arriving after the repair does not bring the block back', () => {
    const base = encoded(baseNote());
    // Android keeps drawing while the agent deletes the block (a plain content delete, as the editor does), and the hub only edits text.
    const { bundles, replicas } = offline(base, {
      agent: (d) => contentFragment(d).delete(blockIndex(d, 'ink1'), 1),
      android: (d) => store(d).add(penStroke('late1', 50, 50)),
      hub: (d) => {
        const p = new Y.XmlText();
        (contentFragment(d).toArray()[0] as Y.XmlElement).insert(1, [p]);
        p.insert(0, ' more');
      },
    });
    const merged = converge(base, bundles, replicas);
    expect(blockIds(merged)).toEqual(['p1', 'p2']);
    expect(strokeIds(merged, 'ink1')).toEqual(['late1', 's1', 's2', 's3']);
    expect(orphanedInkMaps(merged)).toEqual([{ blockId: 'ink1', mapName: 'ink:ink1', strokes: 4 }]);

    // The Hub's materializer collects the orphans as one Hub-authored update.
    const hub = replicaOf(encoded(merged), 'hub');
    const repair: Uint8Array[] = [];
    hub.on('update', (u: Uint8Array) => repair.push(u));
    expect(collectOrphanedInk(hub, 'hub-repair').map((o) => o.blockId)).toEqual(['ink1']);
    expect(repair).toHaveLength(1);
    expect(collectOrphanedInk(hub, 'hub-repair')).toEqual([]); // idempotent, nothing more to write

    // Android had already drawn one more stroke offline (before it learned anything). Deliver the repair and that late update in BOTH orders to a replica that has the merge.
    const lateUpdates: Uint8Array[] = [];
    const android = replicaOf(encoded(merged), 'android');
    android.on('update', (u: Uint8Array) => lateUpdates.push(u));
    store(android).add(penStroke('late2', 70, 70));
    expect(lateUpdates).toHaveLength(1);

    const finals: unknown[] = [];
    for (const order of permutations<Uint8Array>([repair[0]!, lateUpdates[0]!])) {
      const replica = replicaOf(encoded(merged), 'agent');
      for (const u of order) Y.applyUpdate(replica, u);
      expect(blockIds(replica), 'the block never comes back').toEqual(['p1', 'p2']);
      expect(extractFromDoc(replica).passages.map((p) => p.fieldKind)).not.toContain('ink');
      // whichever order, the second collection leaves the same (empty) containers
      collectOrphanedInk(replica, 'hub-repair');
      expect(orphanedInkMaps(replica)).toEqual([]);
      expect(strokeIds(replica, 'ink1')).toEqual([]);
      finals.push((canon(replica) as { content: string; ink: unknown }).content, (canon(replica) as { ink: unknown }).ink);
    }
    expect(finals[0]).toEqual(finals[2]);
    expect(finals[1]).toEqual(finals[3]);
  });

  it('the late stroke can also arrive first and the repair then clears it: the repair applied to every replica converges', () => {
    const base = encoded(baseNote());
    const { bundles, replicas } = offline(base, {
      agent: (d) => contentFragment(d).delete(blockIndex(d, 'ink1'), 1),
      android: (d) => store(d).add(penStroke('late1', 50, 50)),
    });
    const merged = converge(base, bundles, replicas);
    const hub = replicaOf(encoded(merged), 'hub');
    const repair: Uint8Array[] = [];
    hub.on('update', (u: Uint8Array) => repair.push(u));
    collectOrphanedInk(hub, 'hub-repair');
    // every replica receives the repair on top of its own copy of the merged state
    const states = ROLES.map((role) => {
      const doc = replicaOf(encoded(merged), role);
      for (const u of repair) Y.applyUpdate(doc, u);
      return canon(doc);
    });
    expect(states[1]).toEqual(states[0]);
    expect(states[2]).toEqual(states[0]);
    expect((states[0] as { ink: object }).ink).toEqual({});
  });
});

describe('ink merge matrix: concurrent recognition records', () => {
  const baseWithRecord = (): Uint8Array => {
    const doc = baseNote();
    writeRecord(doc, 'ink1', recordOf(doc, 'base text', 'device', 'engine-base'));
    return encoded(doc);
  };
  function recordOf(doc: Y.Doc, text: string, source: InkRecognitionRecord['source'], engine: string, extra: Partial<InkRecognitionRecord> = {}): InkRecognitionRecord {
    return {
      lines: [{ text, strokeIds: ['s1', 's2', 's3'] }],
      engine,
      engineVersion: '1',
      language: 'en',
      strokeHash: currentStrokeHash(doc, 'ink1'),
      recognizedAt: 1_700_000_000_000,
      source,
      ...extra,
    };
  }

  it('a device record and a Hub repair record written for the same strokes: one winner on every replica, never mixed lines, and no duplicated lines', () => {
    const base = encoded(baseNote());
    const { bundles, replicas } = offline(base, {
      agent: (d) => void writeRecord(d, 'ink1', recordOf(d, 'device wrote this', 'device', 'device-engine', { recognizedAt: 1_700_000_000_001 })),
      hub: (d) => void writeRecord(d, 'ink1', recordOf(d, 'hub wrote that', 'hub', 'hub-engine', { recognizedAt: 1_700_000_000_002 }), 'hub-origin'),
    });
    const merged = converge(base, bundles, replicas);
    const record = readRecord(merged, 'ink1')!;
    expect(record).toBeDefined();
    // one line, and it is wholly one writer's: the record's `lines` is one value
    expect(record.lines).toHaveLength(1);
    expect(['device wrote this', 'hub wrote that']).toContain(record.lines[0]!.text);
    // the engine, source and time agree with the lines (every key is written by both, so the same writer wins every key)
    expect(record.source).toBe(record.lines[0]!.text === 'hub wrote that' ? 'hub' : 'device');
    expect(record.engine).toBe(record.source === 'hub' ? 'hub-engine' : 'device-engine');
    // the winner is the writer with the higher client ID: deterministic, the Hub here
    expect(record.lines[0]!.text).toBe('hub wrote that');
    // exactly one passage, no duplicate text
    const passages = extractFromDoc(merged).passages.filter((p) => p.fieldKind === 'ink');
    expect(passages.map((p) => p.text)).toEqual(['hub wrote that']);
    expect(isRecordStale(merged, 'ink1')).toBe(false);
  });

  it('a device record with a confidence against a Hub record without one: the record is never a mix (the winner\'s confidence, or none, goes with its lines)', () => {
    const base = encoded(baseNote());
    const { bundles, replicas } = offline(base, {
      agent: (d) => void writeRecord(d, 'ink1', recordOf(d, 'device text', 'device', 'device-engine', { confidence: 0.9 })),
      hub: (d) => void writeRecord(d, 'ink1', recordOf(d, 'hub text', 'hub', 'hub-engine'), 'hub-origin'),
    });
    const merged = converge(base, bundles, replicas);
    const record = readRecord(merged, 'ink1')!;
    expect(record.lines[0]!.text).toBe('hub text');
    expect(record.confidence).toBeUndefined();
    // and the other way round: the winner has a confidence the loser lacked
    const second = offline(base, {
      agent: (d) => void writeRecord(d, 'ink1', recordOf(d, 'device text', 'device', 'device-engine')),
      hub: (d) => void writeRecord(d, 'ink1', recordOf(d, 'hub text', 'hub', 'hub-engine', { confidence: 0.4 }), 'hub-origin'),
    });
    expect(readRecord(converge(base, second.bundles, second.replicas), 'ink1')).toMatchObject({ source: 'hub', confidence: 0.4 });
  });

  it('a record written for strokes another replica then changed is stale after the merge, still indexed, and a rewrite with the old hash is refused', () => {
    const base = baseWithRecord();
    const { bundles, replicas } = offline(base, {
      agent: (d) => void writeRecord(d, 'ink1', recordOf(d, 'device text', 'device', 'device-engine')),
      android: (d) => store(d).add(penStroke('b1', 200, 10)),
      hub: (d) => void writeRecord(d, 'ink1', recordOf(d, 'hub text', 'hub', 'hub-engine'), 'hub-origin'),
    });
    const merged = converge(base, bundles, replicas);
    // the strokes changed on one replica, the records were computed for the old set: stale on every replica
    expect(isRecordStale(merged, 'ink1')).toBe(true);
    expect(staleContainers(merged).map((c) => c.blockId)).toEqual(['ink1']);
    const old = readRecord(merged, 'ink1')!;
    expect(old.strokeHash).not.toBe(currentStrokeHash(merged, 'ink1'));
    // "stale text beats none": the passage is still indexed
    expect(extractFromDoc(merged).passages.filter((p) => p.fieldKind === 'ink')).toHaveLength(1);
    // a late engine run holding the OLD hash cannot overwrite: it is refused and nothing is written
    const emitted: Uint8Array[] = [];
    merged.on('update', (u: Uint8Array) => emitted.push(u));
    expect(writeRecord(merged, 'ink1', { ...old, lines: [{ text: 'too late', strokeIds: ['s1'] }] })).toBe('stale-input');
    expect(emitted).toHaveLength(0);
    // the fresh input a re-recognition would use carries the NEW hash, and writing it makes the record fresh
    const input = recognitionInputOf(merged, 'ink1')!;
    expect(input.strokeHash).toBe(currentStrokeHash(merged, 'ink1'));
    expect(input.strokes.strokes.map((s) => s.id)).toEqual(expect.arrayContaining(['b1', 's1']));
    expect(writeRecord(merged, 'ink1', { ...old, strokeHash: input.strokeHash, lines: [{ text: 'fresh', strokeIds: ['s1', 'b1'] }] })).toBe('written');
    expect(isRecordStale(merged, 'ink1')).toBe(false);
  });

  it('a record written offline for a stroke another replica erased: the record keeps naming nothing it cannot find and the container is stale', () => {
    const base = baseWithRecord();
    const { bundles, replicas } = offline(base, {
      agent: (d) => store(d).erase(['s3']),
      hub: (d) => void writeRecord(d, 'ink1', recordOf(d, 'hub text', 'hub', 'hub-engine'), 'hub-origin'),
    });
    const merged = converge(base, bundles, replicas);
    expect(isRecordStale(merged, 'ink1')).toBe(true);
    expect(store(merged).has('s3')).toBe(false);
  });
});

describe('ink merge matrix: text edit against an ink block insert at the same position', () => {
  it('a block inserted after the same paragraph by two replicas, a text edit in that paragraph and a new paragraph there: every node survives in one order', () => {
    const base = encoded(baseNote());
    const { bundles, replicas } = offline(base, {
      agent: (d) => {
        const first = contentFragment(d).toArray()[0] as Y.XmlElement;
        (first.get(0) as Y.XmlText).insert(6, ' typed');
        contentFragment(d).insert(1, [paragraph('typed at the same spot', 'agentP')]);
      },
      android: (d) => {
        contentFragment(d).insert(1, [inkBlockNode('inkAndroid', 160)]);
        store(d, 'inkAndroid').add(penStroke('an1', 20, 20));
      },
      hub: (d) => {
        contentFragment(d).insert(1, [inkBlockNode('inkHub', 120), imageNode('imgHub', 'c'.repeat(64), 'pic')]);
        store(d, 'inkHub').add(penStroke('hb1', 20, 20));
      },
    });
    const merged = converge(base, bundles, replicas);
    const ids = blockIds(merged);
    expect(ids.slice().sort()).toEqual(['agentP', 'imgHub', 'ink1', 'inkAndroid', 'inkHub', 'p1', 'p2'].sort());
    expect(ids[0]).toBe('p1');
    expect(ids[ids.length - 1]).toBe('p2');
    expect(new Set(ids).size).toBe(ids.length);
    expect(findDuplicateBlockIds(merged).size).toBe(0);
    expect(strokeIds(merged, 'inkAndroid')).toEqual(['an1']);
    expect(strokeIds(merged, 'inkHub')).toEqual(['hb1']);
    expect(strokeIds(merged, 'ink1')).toEqual(['s1', 's2', 's3']);
    expect(orphanedInkMaps(merged)).toEqual([]);
    expect(contentFragment(merged).toString()).toContain('before typed');
  });

  it('the same block ID inserted by two replicas is a duplicate ID (the existing repair settles it): both converge to the same duplicate and keep their strokes map', () => {
    const base = encoded(baseNote());
    const { bundles, replicas } = offline(base, {
      agent: (d) => {
        contentFragment(d).insert(1, [inkBlockNode('dupe')]);
        store(d, 'dupe').add(penStroke('x1', 10, 10));
      },
      android: (d) => {
        contentFragment(d).insert(1, [inkBlockNode('dupe')]);
        store(d, 'dupe').add(penStroke('y1', 10, 10));
      },
    });
    const merged = converge(base, bundles, replicas);
    expect(findDuplicateBlockIds(merged).get('dupe')).toBe(2);
    expect(strokeIds(merged, 'dupe')).toEqual(['x1', 'y1']);
  });
});
