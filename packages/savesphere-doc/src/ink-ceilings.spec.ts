import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { INK_LIMITS, InkLimitError, InkStore, inkStatus, measureInkMap, packStrokeData, strokeCost } from '@dude-devtools/savesphere-ink';
import type { PlacedStroke } from '@dude-devtools/savesphere-ink';
import { contentFragment, createNoteDoc, inkMapName } from './doc.js';
import { inkBlockNode, paragraph, penStroke, prng } from './__fixtures__/note-builder.js';
import { measureDocInk } from './ink.js';
import { DOC_STATE_CEILING_BYTES, DOC_UPDATE_CEILING_BYTES, captureUpdates, checkStateCeiling, checkUpdateCeiling, measureDoc, updateFromBase64, updateToBase64 } from './size.js';
import { forkSnapshot } from './snapshot.js';

/**
 * The ink size ceilings against the document ceilings (32-SS4, Milestone 975, PD-219, PD-161): 4,000 strokes per container, 3 MiB of encoded ink per note, 48 KiB per transaction, 12,000 points per
 * stroke, and what a document sitting at those limits does to the snapshot and the update paths. The stroke store refuses a LOCAL write over a limit with `InkLimitError`; a MERGE can exceed a limit
 * (concurrent adds) and is flagged, never rejected (the next local write is refused).
 */
const KIB = 1024;
const MIB = 1024 * KIB;

/** A stroke of `points` points whose coordinates are random, so the codec cannot predict them: the worst case for the byte limits. */
function noisy(id: string, points: number, seed: number): PlacedStroke {
  const random = prng(seed);
  return {
    id, tool: 'pen', brush: 'pressure-pen', size: 2.4, color: 'auto', startTime: 1000,
    points: Array.from({ length: points }, (_, i) => ({ x: random() * 4000, y: random() * 4000, t: i * 4 + Math.floor(random() * 3), pressure: random(), tilt: random() * 1.5, orientation: random() * 6 })),
  };
}
/** The smallest legal stroke (two points). */
const tiny = (id: string): PlacedStroke => penStroke(id, 10, 10, 2);

const noteWithBlocks = (...ids: string[]): Y.Doc => {
  const doc = createNoteDoc();
  contentFragment(doc).insert(0, [paragraph('text', 'p1'), ...ids.map((id) => inkBlockNode(id))]);
  return doc;
};
const newStore = (doc: Y.Doc, block: string, options: ConstructorParameters<typeof InkStore>[1] = {}): InkStore => new InkStore(doc, { container: inkMapName(block), ...options });

describe('ink ceilings: 4,000 strokes per container', () => {
  it('accepts 4,000, refuses the 4,001st with the documented error and writes nothing, then offers the next block', () => {
    const doc = noteWithBlocks('ink1', 'ink2');
    const store = newStore(doc, 'ink1');
    const updates = captureUpdates(doc, () => store.addMany(Array.from({ length: 4000 }, (_, i) => tiny(`t${i}`))));
    expect(store.size).toBe(4000);
    // ten transactions of at most 400 strokes (paste/import chunk), every one far under the 256 KiB update ceiling
    expect(updates).toHaveLength(10);
    for (const u of updates) expect(checkUpdateCeiling(u).ok).toBe(true);

    const before = Y.encodeStateAsUpdate(doc);
    let error: unknown;
    const refused = captureUpdates(doc, () => {
      try {
        store.add(tiny('t4000'));
      } catch (e) {
        error = e;
      }
    });
    expect(error).toBeInstanceOf(InkLimitError);
    expect((error as InkLimitError).reason).toBe('strokes');
    expect((error as InkLimitError).name).toBe('InkLimitError');
    expect((error as InkLimitError).message).toBe('ink store: a container holds at most 4000 strokes');
    expect(refused).toEqual([]);
    expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
    expect(store.status()).toMatchObject({ strokes: 4000, strokesRemaining: 0, full: true, overLimit: false });

    // "Continue in a new ink block": the next container has room, and the note-level ink count is the sum
    newStore(doc, 'ink2').add(tiny('n1'));
    expect(measureDocInk(doc).strokes).toBe(4001);
  });

  it('a note with a container at the ceiling snapshots, loads and round-trips the bridge within the state and update ceilings', () => {
    const doc = noteWithBlocks('ink1');
    newStore(doc, 'ink1').addMany(Array.from({ length: 4000 }, (_, i) => penStroke(`s${i}`, (i % 50) * 20, Math.floor(i / 50) * 12, 14)));
    const size = measureDoc(doc);
    expect(size.inkStrokes).toBe(4000);
    expect(checkStateCeiling(size.stateBytes)).toEqual({ ok: true });
    expect(size.stateBytes).toBeLessThan(DOC_STATE_CEILING_BYTES / 2);
    expect(size.stateBytesV2).toBeLessThanOrEqual(size.stateBytes);
    // the full state is what a replica rebases onto or the Hub snapshots: it loads into a fresh document with every stroke
    const state = Y.encodeStateAsUpdate(doc);
    const loaded = forkSnapshot(state);
    expect(newStore(loaded, 'ink1').strokes()).toHaveLength(4000);
    expect(Y.encodeStateVector(loaded)).toEqual(Y.encodeStateVector(doc));
    // and the Android bridge carries it as base64 (the init frame) unchanged
    const bridged = new Y.Doc();
    Y.applyUpdate(bridged, updateFromBase64(updateToBase64(state)));
    expect(Y.encodeStateAsUpdate(bridged)).toEqual(state);
  });
});

describe('ink ceilings: 3 MiB of encoded ink per note', () => {
  it('counts blob bytes plus 32 per stroke across the note\'s containers and refuses at the exact boundary', () => {
    const doc = noteWithBlocks('a', 'b');
    const stroke = noisy('big', 2000, 5);
    const cost = strokeCost(packStrokeData(stroke).length);
    const a = newStore(doc, 'a');
    // exactly at the limit: allowed
    const exact = newStore(doc, 'b', { otherInkBytes: () => INK_LIMITS.maxInkBytesPerNote - cost });
    expect(() => exact.add({ ...stroke, id: 'fits' })).not.toThrow();
    expect(exact.status().bytesRemaining).toBe(0);
    expect(exact.status().full).toBe(true);
    // one byte more: refused with the 'bytes' reason and the documented message
    const over = newStore(doc, 'a', { otherInkBytes: () => INK_LIMITS.maxInkBytesPerNote - cost + 1 });
    let error: unknown;
    try {
      over.add({ ...stroke, id: 'nope' });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(InkLimitError);
    expect((error as InkLimitError).reason).toBe('bytes');
    expect((error as InkLimitError).message).toBe(`ink store: a note holds at most ${3 * MIB} bytes of ink`);
    expect(a.size).toBe(0);
  });

  it('a note filled to the ink ceiling stays inside the 4 MiB state ceiling and its snapshot loads, snapshots and encodes in v2', () => {
    const doc = noteWithBlocks('a', 'b');
    // fill block `a` with the heaviest strokes the codec allows (12,000 random points each) until the byte limit refuses the next one
    const a = newStore(doc, 'a', { newId: () => 'x' });
    const b = newStore(doc, 'b', { otherInkBytes: () => measureInkMap(a.map).bytes });
    let heavy = 0;
    for (;;) {
      try {
        a.add(noisy(`h${heavy}`, INK_LIMITS.maxPointsPerStroke, heavy + 1));
        heavy++;
      } catch (e) {
        expect(e).toBeInstanceOf(InkLimitError);
        expect((e as InkLimitError).reason).toBe('bytes');
        break;
      }
    }
    expect(heavy).toBeGreaterThan(20);
    const usage = measureDocInk(doc);
    expect(usage.bytes).toBeLessThanOrEqual(INK_LIMITS.maxInkBytesPerNote);
    expect(INK_LIMITS.maxInkBytesPerNote - usage.bytes).toBeLessThan(strokeCost(packStrokeData(noisy('h', INK_LIMITS.maxPointsPerStroke, heavy + 1)).length));
    expect(a.status()).toMatchObject({ full: false, overLimit: false });
    expect(a.status().bytesRemaining).toBeLessThan(strokeCost(packStrokeData(noisy('h', INK_LIMITS.maxPointsPerStroke, heavy + 1)).length));
    // the other container sees the same ceiling (the limit is per note, not per container)
    expect(() => b.add(noisy('other', INK_LIMITS.maxPointsPerStroke, 999))).toThrow(InkLimitError);
    // a small stroke may still fit in what is left, and then the note is full for real
    const room = INK_LIMITS.maxInkBytesPerNote - usage.bytes;
    if (room > strokeCost(packStrokeData(tiny('probe')).length)) expect(() => b.add(tiny('small'))).not.toThrow();

    const size = measureDoc(doc);
    expect(size.inkBytes).toBeLessThanOrEqual(INK_LIMITS.maxInkBytesPerNote);
    // PD-219: ink at its ceiling leaves room of the 4 MiB state for text and history
    expect(size.stateBytes).toBeLessThan(DOC_STATE_CEILING_BYTES);
    expect(checkStateCeiling(size.stateBytes)).toEqual({ ok: true });
    expect(size.stateBytes - size.inkBytes).toBeLessThan(1 * MIB);
    const state = Y.encodeStateAsUpdate(doc);
    const loaded = forkSnapshot(state);
    expect(measureDoc(loaded).inkStrokes).toBe(measureDoc(doc).inkStrokes);
    expect(measureDocInk(loaded).bytes).toBe(size.inkBytes);
    const viaV2 = new Y.Doc();
    Y.applyUpdateV2(viaV2, Y.encodeStateAsUpdateV2(doc));
    expect(Y.encodeStateVector(viaV2)).toEqual(Y.encodeStateVector(doc));
  });
});

describe('ink ceilings: transactions (48 KiB) and updates', () => {
  it('writes a paste of heavy strokes in transactions that close at 48 KiB of stroke data, each update far inside the 256 KiB ceiling', () => {
    const doc = noteWithBlocks('ink1');
    const store = newStore(doc, 'ink1');
    const strokes = Array.from({ length: 120 }, (_, i) => noisy(`n${i}`, 700, i + 1)); // about 2.6 KiB each: ~18 per transaction
    const dataBytes = packStrokeData(strokes[0]!).length;
    const perTransaction = Math.floor(INK_LIMITS.transactionByteBudget / dataBytes);
    expect(perTransaction).toBeGreaterThan(4);
    expect(perTransaction).toBeLessThan(120);
    const base = Y.encodeStateAsUpdate(doc);
    const updates = captureUpdates(doc, () => store.addMany(strokes));
    expect(updates.length).toBe(Math.ceil(120 / perTransaction));
    for (const u of updates) {
      expect(u.byteLength).toBeLessThanOrEqual(INK_LIMITS.transactionByteBudget + 2 * KIB);
      expect(checkUpdateCeiling(u).ok).toBe(true);
    }
    // replaying only the updates rebuilds the same ink
    const rebuilt = new Y.Doc();
    Y.applyUpdate(rebuilt, base);
    for (const u of updates) Y.applyUpdate(rebuilt, u);
    expect(newStore(rebuilt, 'ink1').ids().sort()).toEqual(strokes.map((s) => s.id).sort());
  });

  it('a single stroke over the byte budget is written whole in its own transaction (an item is never split by the budget)', () => {
    const doc = noteWithBlocks('ink1');
    const store = newStore(doc, 'ink1');
    const heavy = noisy('heavy', INK_LIMITS.maxPointsPerStroke, 3);
    const bytes = packStrokeData(heavy).length;
    expect(bytes).toBeGreaterThan(INK_LIMITS.transactionByteBudget);
    const updates = captureUpdates(doc, () => store.addMany([tiny('before'), heavy, tiny('after')]));
    // the heavy stroke closes the tiny one's transaction first and ends up alone
    expect(updates.length).toBe(3);
    const sizes = updates.map((u) => u.byteLength).sort((a, b) => b - a);
    expect(sizes[0]).toBeGreaterThan(INK_LIMITS.transactionByteBudget);
    // the worst case (random points, 12,000 of them) is still one update the ceiling accepts
    expect(checkUpdateCeiling(updates.find((u) => u.byteLength === sizes[0])!)).toEqual({ ok: true });
  });

  it('paste and import write at most 400 strokes per transaction, lasso edits at most 500', () => {
    const doc = noteWithBlocks('ink1');
    const store = newStore(doc, 'ink1');
    const ids = Array.from({ length: 1000 }, (_, i) => `t${i}`);
    expect(captureUpdates(doc, () => store.addMany(ids.map(tiny))).length).toBe(3);
    expect(captureUpdates(doc, () => store.recolour(ids, '#ff0000')).length).toBe(2);
  });

  it('an update over 256 KiB (a hostile or broken writer; the store itself never makes one) is flagged by the ceiling check, and a state over 4 MiB by the state check', () => {
    const doc = noteWithBlocks('ink1');
    const hostile = captureUpdates(doc, () => {
      const entry = new Y.Map<unknown>();
      doc.getMap<Y.Map<unknown>>(inkMapName('ink1')).set('forged', entry);
      entry.set('d', new Uint8Array(DOC_UPDATE_CEILING_BYTES + 1));
    });
    const total = hostile.reduce((n, u) => n + u.byteLength, 0);
    expect(total).toBeGreaterThan(DOC_UPDATE_CEILING_BYTES);
    expect(hostile.some((u) => !checkUpdateCeiling(u).ok)).toBe(true);
    expect(checkUpdateCeiling(hostile.find((u) => u.byteLength > DOC_UPDATE_CEILING_BYTES)!)).toMatchObject({ ok: false, reason: 'update-too-large', limit: DOC_UPDATE_CEILING_BYTES });
    expect(checkStateCeiling(DOC_STATE_CEILING_BYTES + 1)).toMatchObject({ ok: false, reason: 'doc-too-large', limit: DOC_STATE_CEILING_BYTES });
  });
});

describe('ink ceilings: 12,000 points per stroke', () => {
  it('12,000 points stay one stroke, 12,001 split in two that join end to end, 30,000 split in three; none exceeds the limit', () => {
    let n = 0;
    const doc = noteWithBlocks('ink1');
    const store = newStore(doc, 'ink1', { newId: () => `piece${++n}` });
    expect(store.add(noisy('exact', 12000, 1))).toEqual(['exact']);
    expect(store.add(noisy('over', 12001, 2))).toEqual(['over', 'piece1']);
    expect(store.add(noisy('long', 30000, 3))).toEqual(['long', 'piece2', 'piece3']);
    for (const s of store.strokes()) expect(s.points.length).toBeLessThanOrEqual(INK_LIMITS.maxPointsPerStroke);
    // the pieces cover every point: (30000 - 1) points need 3 pieces of 11,999 steps
    const long = ['long', 'piece2', 'piece3'].map((id) => store.get(id)!);
    expect(long.map((s) => s.points.length)).toEqual([12000, 12000, 6002]);
    for (let i = 0; i + 1 < long.length; i++) {
      const last = long[i]!.points[long[i]!.points.length - 1]!;
      expect(long[i + 1]!.points[0]!.x).toBeCloseTo(last.x, 1);
      expect(long[i + 1]!.points[0]!.y).toBeCloseTo(last.y, 1);
      expect(long[i + 1]!.points[0]!.t).toBe(0);
    }
  });

  it('a store without a way to name the pieces refuses the stroke with the `points` reason and writes nothing', () => {
    const doc = noteWithBlocks('ink1');
    const store = newStore(doc, 'ink1');
    const before = Y.encodeStateAsUpdate(doc);
    let error: unknown;
    try {
      store.add(noisy('long', 12001, 4));
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(InkLimitError);
    expect((error as InkLimitError).reason).toBe('points');
    expect((error as InkLimitError).message).toContain('12000 points');
    expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
  });
});

describe('ink ceilings: a merge over a limit is flagged, not rejected', () => {
  it('two replicas that each stay under 4,000 merge to a container over it: everything is kept, `overLimit` and `full` are set, the next local add is refused and erasing makes room', () => {
    const base = noteWithBlocks('ink1');
    const stateOf = (doc: Y.Doc): Uint8Array => Y.encodeStateAsUpdate(doc);
    const make = (clientID: number, prefix: string, count: number): InkStore => {
      const doc = createNoteDoc();
      doc.clientID = clientID;
      Y.applyUpdate(doc, stateOf(base));
      const store = newStore(doc, 'ink1');
      store.addMany(Array.from({ length: count }, (_, i) => tiny(`${prefix}${i}`)));
      return store;
    };
    const a = make(11, 'a', 2600);
    const b = make(22, 'b', 2600);
    Y.applyUpdate(a.doc, stateOf(b.doc));
    Y.applyUpdate(b.doc, stateOf(a.doc));
    for (const store of [a, b]) {
      expect(store.size).toBe(5200);
      expect(store.status()).toMatchObject({ strokes: 5200, strokesRemaining: -1200, full: true, overLimit: true });
      expect(() => store.add(tiny('more'))).toThrow(InkLimitError);
    }
    expect(inkStatus({ strokes: 5200, bytes: 0 }).overLimit).toBe(true);
    // still not enough room after erasing 1,200 (the container is exactly full), then one more makes room
    a.erase(Array.from({ length: 1200 }, (_, i) => `a${i}`));
    expect(a.status()).toMatchObject({ strokes: 4000, full: true, overLimit: false });
    a.erase(['a1200']);
    expect(() => a.add(tiny('more'))).not.toThrow();
  });

  it('a merged note over the 3 MiB ink limit is flagged by the status, which refuses further strokes in every container', () => {
    const left = noteWithBlocks('ink1');
    left.clientID = 31;
    const right = createNoteDoc();
    right.clientID = 32;
    Y.applyUpdate(right, Y.encodeStateAsUpdate(left));
    // each side stays at 2 MiB of ink, which is fine alone and 4 MiB together
    const fill = (doc: Y.Doc, prefix: string, seed: number): void => {
      const store = newStore(doc, 'ink1');
      for (let i = 0; measureInkMap(store.map).bytes < 2 * MIB; i++) store.add(noisy(`${prefix}${i}`, 12000, seed + i));
    };
    fill(left, 'l', 100);
    fill(right, 'r', 500);
    Y.applyUpdate(left, Y.encodeStateAsUpdate(right));
    const merged = newStore(left, 'ink1');
    const status = merged.status();
    expect(status.bytes).toBeGreaterThan(INK_LIMITS.maxInkBytesPerNote);
    expect(status).toMatchObject({ full: true, overLimit: true });
    expect(() => merged.add(tiny('x'))).toThrow(InkLimitError);
    // the merged state is what it is: still loadable (it may exceed the 4 MiB state ceiling, which the Hub and the editor host answer, see their specs)
    expect(forkSnapshot(Y.encodeStateAsUpdate(left)).getMap(inkMapName('ink1')).size).toBe(merged.size);
  });
});
