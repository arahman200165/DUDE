import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  DOC_STATE_CEILING_BYTES, DOC_UPDATE_CEILING_BYTES, captureUpdates, contentFragment, createNoteDoc, currentStrokeHash, inkMapName, measureDoc, readRecord, writeRecord,
} from '@dude-devtools/savesphere-doc';
import { INK_LIMITS, InkLimitError, InkStore } from '@dude-devtools/savesphere-ink';
import type { PlacedStroke } from '@dude-devtools/savesphere-ink';
import { DocError, DOC_BATCH_CEILING_BYTES } from './doc-store.js';
import { docFixture } from './doc-test-helpers.js';
import type { DocFixture } from './doc-test-helpers.js';

/**
 * The ink size ceilings as the Hub enforces them (32-SS4, Milestone 975, PD-161, PD-219). The stroke store refuses a local write over an ink limit (`InkLimitError`); a REMOTE update is not
 * trusted to have honoured that, so the Hub applies only the document ceilings: 256 KiB per update, 512 KiB per batch push and 4 MiB of merged state, each refused with a `DocError` (HTTP 413), audited
 * as `savesphere.doc-refused` (identifiers and sizes only), and the document, its sequence number and its cached copy left exactly as they were.
 */
const fixtures: DocFixture[] = [];
const make = (options: Parameters<typeof docFixture>[0] = {}): DocFixture => {
  const f = docFixture(options);
  fixtures.push(f);
  return f;
};
afterEach(() => { for (const f of fixtures.splice(0)) f.close(); });

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const noisy = (id: string, points: number, seed: number): PlacedStroke => {
  const random = rng(seed);
  return {
    id, tool: 'pen', brush: 'pressure-pen', size: 2.4, color: 'auto', startTime: 1000,
    points: Array.from({ length: points }, (_, i) => ({ x: random() * 4000, y: random() * 4000, t: i * 4 + Math.floor(random() * 3), pressure: random(), tilt: random() * 1.5, orientation: random() * 6 })),
  };
};
const tiny = (id: string): PlacedStroke => noisy(id, 2, 9);

/** The base note as one writer's updates, and a client fork of it. */
function base(): { updates: Uint8Array[]; fork(clientID: number): Y.Doc } {
  const doc = createNoteDoc();
  doc.clientID = 7;
  const updates = captureUpdates(doc, () => {
    const p = new Y.XmlElement('paragraph');
    p.setAttribute('blockId', 'p1');
    const ink = new Y.XmlElement('inkBlock');
    ink.setAttribute('blockId', 'ink1');
    contentFragment(doc).insert(0, [p, ink]);
  });
  const state = Y.encodeStateAsUpdate(doc);
  return { updates, fork: (clientID) => { const d = createNoteDoc(); d.clientID = clientID; Y.applyUpdate(d, state); return d; } };
}
const seed = (f: DocFixture, id: string, updates: readonly Uint8Array[]): void => { for (const u of updates) f.store.applyUpdate(id, u, 'base'); };
/** A hostile or broken writer: an ink entry whose blob is `bytes` long, written without the store's limits. */
const forge = (doc: Y.Doc, key: string, bytes: number): Uint8Array[] => captureUpdates(doc, () => doc.transact(() => {
  const entry = new Y.Map<unknown>();
  doc.getMap<Y.Map<unknown>>(inkMapName('ink1')).set(key, entry);
  entry.set('d', new Uint8Array(bytes).fill(7));
}));
const catching = (run: () => unknown): DocError => {
  try {
    run();
  } catch (e) {
    expect(e).toBeInstanceOf(DocError);
    return e as DocError;
  }
  throw new Error('expected the call to be refused');
};

describe('Hub ink ceilings: an update over 256 KiB', () => {
  it('is refused as update-too-large, audited without content, and leaves the document, the sequence number and the log alone', () => {
    const f = make();
    const id = f.note('a');
    const b = base();
    seed(f, id, b.updates);
    const seq = f.store.getState(id).seq;
    const before = f.store.getState(id).state;
    const client = b.fork(1101);
    const [update] = forge(client, 'forged', DOC_UPDATE_CEILING_BYTES + 1024);
    expect(update!.byteLength).toBeGreaterThan(DOC_UPDATE_CEILING_BYTES);
    const error = catching(() => f.store.applyUpdate(id, update!, 'dev-1'));
    expect(error.code).toBe('update-too-large');
    expect(f.audits.at(-1)).toMatchObject({ event: 'savesphere.doc-refused', outcome: 'denied', deviceId: 'dev-1', detail: { reason: 'update-too-large', limit: DOC_UPDATE_CEILING_BYTES } });
    expect(JSON.stringify(f.audits.at(-1))).not.toContain('forged');
    expect(f.store.getState(id).seq).toBe(seq);
    expect(f.store.getState(id).state).toEqual(before);
    expect(f.store.pullUpdates(id, 0, 1000).updates).toHaveLength(seq);
  });

  it('a batch push over 512 KiB is refused as a whole even though each update is within 256 KiB (all or none)', () => {
    const f = make();
    const id = f.note('a');
    const b = base();
    seed(f, id, b.updates);
    const client = b.fork(1101);
    const updates = ['x1', 'x2', 'x3'].map((key) => forge(client, key, 200 * 1024)[0]!);
    for (const u of updates) expect(u.byteLength).toBeLessThanOrEqual(DOC_UPDATE_CEILING_BYTES);
    expect(updates.reduce((n, u) => n + u.byteLength, 0)).toBeGreaterThan(DOC_BATCH_CEILING_BYTES);
    const seq = f.store.getState(id).seq;
    expect(catching(() => f.store.batchPush(id, updates, 'dev-1')).code).toBe('batch-too-large');
    expect(f.store.getState(id).seq).toBe(seq);
    expect([...hubInk(f, id).getMap(inkMapName('ink1')).keys()]).toEqual([]);
  });
});

const hubInk = (f: DocFixture, id: string): Y.Doc => {
  const doc = createNoteDoc();
  Y.applyUpdate(doc, f.store.getState(id).state);
  return doc;
};

describe('Hub ink ceilings: the merged state over the state ceiling', () => {
  it('a remote ink update that would push the state over the limit is refused as doc-too-large and never reaches the cached copy', () => {
    const f = make({ limits: { stateBytes: 24 * 1024 } });
    const id = f.note('a');
    const b = base();
    seed(f, id, b.updates);
    const client = b.fork(1101);
    const store = new InkStore(client, { container: inkMapName('ink1') });
    const accepted: string[] = [];
    let refused: DocError | undefined;
    for (let i = 0; i < 40 && refused === undefined; i++) {
      const updates = captureUpdates(client, () => store.add(noisy(`n${i}`, 800, i + 1)));
      try {
        for (const u of updates) f.store.applyUpdate(id, u, 'dev-1');
        accepted.push(`n${i}`);
      } catch (e) {
        refused = e as DocError;
      }
    }
    expect(refused).toBeInstanceOf(DocError);
    expect(refused!.code).toBe('doc-too-large');
    expect(accepted.length).toBeGreaterThan(0);
    expect(f.audits.at(-1)).toMatchObject({ event: 'savesphere.doc-refused', detail: { reason: 'doc-too-large', limit: 24 * 1024 } });
    // exactly the accepted strokes are in the Hub's document, in its stored state and in a fresh load
    const strokes = (): string[] => [...hubInk(f, id).getMap(inkMapName('ink1')).keys()].sort();
    expect(strokes()).toEqual([...accepted].sort());
    expect(f.store.getState(id).bytes).toBeLessThanOrEqual(24 * 1024);
    f.store.evict(id);
    expect(strokes()).toEqual([...accepted].sort());
  });

  it('a Hub-authored recognition record that would exceed the ceiling throws doc-too-large and the record is not kept (the job reports too-large)', () => {
    const b = base();
    const client = b.fork(1101);
    const strokeUpdates = captureUpdates(client, () => new InkStore(client, { container: inkMapName('ink1') }).addMany([noisy('s1', 300, 1)]));
    // measure the note on a scratch Hub, then give the real one a ceiling 60 bytes above it: a record line cannot fit
    const scratch = make();
    const scratchId = scratch.note('a');
    seed(scratch, scratchId, b.updates);
    for (const u of strokeUpdates) scratch.store.applyUpdate(scratchId, u, 'dev-1');
    const limit = scratch.store.getState(scratchId).bytes + 60;

    const f = make({ limits: { stateBytes: limit } });
    const id = f.note('a');
    seed(f, id, b.updates);
    for (const u of strokeUpdates) f.store.applyUpdate(id, u, 'dev-1');
    const seq = f.store.getState(id).seq;
    const hubWrite = (): unknown => f.store.hubEdit(id, (doc) => writeRecord(doc, 'ink1', {
      lines: [{ text: 'a line of recognized handwriting that is long enough to matter', strokeIds: ['s1'] }], engine: 'e', engineVersion: '1', language: 'en',
      strokeHash: currentStrokeHash(doc, 'ink1'), recognizedAt: 1, source: 'hub',
    }, 'hub-origin'));
    expect(catching(hubWrite).code).toBe('doc-too-large');
    expect(f.audits.at(-1)).toMatchObject({ event: 'savesphere.doc-refused', detail: { reason: 'doc-too-large', limit } });
    expect(f.store.getState(id).seq).toBe(seq);
    expect(readRecord(hubInk(f, id), 'ink1')).toBeUndefined();
    // the cached copy was dropped with the failed edit: a second try fails the same way instead of finding a half-written record
    expect(catching(hubWrite).code).toBe('doc-too-large');
    f.store.evict(id);
    expect(readRecord(hubInk(f, id), 'ink1')).toBeUndefined();
  });

  it('a note at the 3 MiB ink ceiling is stored, snapshotted and reloaded within the 4 MiB state ceiling; a forged update that crosses 4 MiB is refused', { timeout: 120_000 }, () => {
    const f = make();
    const id = f.note('a');
    const b = base();
    seed(f, id, b.updates);
    const client = b.fork(1101);
    const store = new InkStore(client, { container: inkMapName('ink1') });
    // fill the note to its ink ceiling the way an editor does: one finished stroke per transaction, each pushed to the Hub
    let strokes = 0;
    for (;;) {
      let updates: Uint8Array[];
      try {
        updates = captureUpdates(client, () => store.add(noisy(`h${strokes}`, INK_LIMITS.maxPointsPerStroke, strokes + 1)));
      } catch (e) {
        expect(e).toBeInstanceOf(InkLimitError);
        break;
      }
      for (const u of updates) {
        expect(u.byteLength).toBeLessThanOrEqual(DOC_UPDATE_CEILING_BYTES);
        f.store.applyUpdate(id, u, 'dev-1');
      }
      strokes++;
    }
    expect(strokes).toBeGreaterThan(20);
    const state = f.store.getState(id);
    expect(state.bytes).toBeLessThan(DOC_STATE_CEILING_BYTES);
    expect(measureDoc(hubInk(f, id)).inkBytes).toBeLessThanOrEqual(INK_LIMITS.maxInkBytesPerNote);
    expect(measureDoc(hubInk(f, id)).inkStrokes).toBe(strokes);
    // a snapshot of that state is stored and the document reloads from the database identically
    f.store.createSnapshot(id, 'named', { label: 'at the ceiling' });
    f.store.evict(id);
    expect(f.store.getState(id).state).toEqual(state.state);
    expect(f.store.getState(id).seq).toBe(state.seq);
    // the strokes keep arriving through a hostile writer that ignores the ink limits: each 200 KiB update is within the update ceiling, and one of them crosses the state ceiling
    const hostile = b.fork(4404);
    Y.applyUpdate(hostile, f.store.getState(id).state);
    let refused: DocError | undefined;
    for (let i = 0; i < 12 && refused === undefined; i++) {
      const [u] = forge(hostile, `forged${i}`, 200 * 1024);
      try {
        f.store.applyUpdate(id, u!, 'dev-evil');
      } catch (e) {
        refused = e as DocError;
      }
    }
    expect(refused?.code).toBe('doc-too-large');
    expect(f.store.getState(id).bytes).toBeLessThanOrEqual(DOC_STATE_CEILING_BYTES);
  });
});
