import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { contentFragment, createNoteDoc, isElement } from './doc.js';
import { DOC_STATE_CEILING_BYTES, DOC_UPDATE_CEILING_BYTES, captureUpdates, checkStateCeiling, checkUpdateCeiling, measureDoc, updateFromBase64, updateToBase64 } from './size.js';
import { extractPassages } from './extract.js';
import { buildNote, makeWords, paragraph, prng, sequentialIds, type BuildOptions } from './__fixtures__/note-builder.js';

const kib = (n: number): string => `${(n / 1024).toFixed(1)} KiB`;

const paragraphsOf = (doc: Y.Doc): Y.XmlElement[] => contentFragment(doc).toArray().filter((n): n is Y.XmlElement => isElement(n) && n.nodeName === 'paragraph');

function plainBytes(doc: Y.Doc): number {
  return extractPassages(doc).reduce((sum, p) => sum + p.text.length, 0);
}

describe('document size ceiling measurement (spike 861 criterion c)', () => {
  const cases: [string, BuildOptions][] = [
    ['1k words', { words: 1_000 }],
    ['10k words', { words: 10_000 }],
    ['50k words', { words: 50_000 }],
    ['10k words, table-heavy', { words: 10_000, tableEvery: 2 }],
    ['10k words, 1-word blocks', { words: 10_000, paragraphWords: 1, headingEvery: 1_000_000, listEvery: 0 }],
    ['200k words', { words: 200_000 }],
    ['500k words', { words: 500_000 }],
  ];

  it('measures state bytes for realistic notes', () => {
    const rows: string[] = [];
    for (const [label, options] of cases) {
      const built = buildNote(options);
      const size = measureDoc(built.doc);
      const maxUpdate = Math.max(...built.updates.map(u => u.byteLength));
      const plain = plainBytes(built.doc);
      rows.push(
        `${label.padEnd(26)} words=${String(built.words).padStart(7)} blocks=${String(built.blocks).padStart(6)} text=${kib(plain).padStart(10)} state=${kib(size.stateBytes).padStart(10)} (v2 ${kib(size.stateBytesV2).padStart(10)}) overhead=${((size.stateBytes / plain) * 100 - 100).toFixed(0)}% biggest 50-block update=${kib(maxUpdate)}`,
      );
      if (options.words <= 50_000) expect(checkStateCeiling(size.stateBytes).ok).toBe(true);
    }
    console.log(`[861] state size by note:\n${rows.join('\n')}`);
  });

  it('measures typical update sizes', () => {
    const { doc } = buildNote({ words: 10_000, seed: 3 });
    const blocks = paragraphsOf(doc);
    const random = prng(11);
    const nextId = sequentialIds('upd');
    const sizeOf = (edit: () => void): number => captureUpdates(doc, edit).reduce((sum, u) => sum + u.byteLength, 0);
    const keystroke = sizeOf(() => (blocks[10].get(0) as Y.XmlText).insert(5, 'a'));
    const word = sizeOf(() => (blocks[10].get(0) as Y.XmlText).insert(8, 'overload '));
    const deleteWord = sizeOf(() => (blocks[10].get(0) as Y.XmlText).delete(8, 9));
    const newParagraph = sizeOf(() => contentFragment(doc).insert(20, [paragraph(makeWords(60, random), nextId())]));
    const paste2k = sizeOf(() => contentFragment(doc).insert(20, Array.from({ length: 33 }, () => paragraph(makeWords(60, random), nextId()))));
    const bold = sizeOf(() => (blocks[12].get(0) as Y.XmlText).format(0, 10, { bold: {} }));
    console.log(`[861] typical updates: keystroke=${keystroke} B, word=${word} B, delete word=${deleteWord} B, new 60-word paragraph=${newParagraph} B, 2k-word paste=${kib(paste2k)}, bold format=${bold} B`);
    expect(keystroke).toBeLessThan(80);
    expect(paste2k).toBeLessThan(DOC_UPDATE_CEILING_BYTES);
  });

  it('measures state growth under editing churn (tombstones)', () => {
    const { doc } = buildNote({ words: 10_000, seed: 4 });
    const before = measureDoc(doc).stateBytes;
    const random = prng(21);
    const blocks = paragraphsOf(doc);
    // 6,000 single-character typing updates (each its own transaction) and 1,500 deletions of short ranges.
    let updates = 0;
    let updateBytes = 0;
    doc.on('update', (u: Uint8Array) => {
      updates++;
      updateBytes += u.byteLength;
    });
    for (let i = 0; i < 6_000; i++) {
      const text = blocks[Math.floor(random() * blocks.length)].get(0) as Y.XmlText;
      text.insert(Math.floor(random() * 20), String.fromCharCode(97 + Math.floor(random() * 26)));
    }
    for (let i = 0; i < 1_500; i++) {
      const text = blocks[Math.floor(random() * blocks.length)].get(0) as Y.XmlText;
      const length = text.length;
      if (length > 30) text.delete(Math.floor(random() * (length - 5)), 3);
    }
    const after = measureDoc(doc).stateBytes;
    console.log(`[861] churn on 10k words: state ${kib(before)} -> ${kib(after)} after 6000 keystrokes + 1500 deletes; ${updates} updates totalling ${kib(updateBytes)} (avg ${(updateBytes / updates).toFixed(0)} B)`);
    console.log(`[861] churn: scattered single-character edits cost about ${((after - before) / 7_500).toFixed(1)} B of permanent state each (worst case: every edit lands at a new position)`);
    // Worst case by construction; it must stay linear in the number of scattered edits, not blow up.
    expect(after).toBeLessThan(before * 4);
  });

  it('contiguous typing merges into one struct run, so typing a long block key by key stays near the text size', () => {
    const doc = createNoteDoc();
    contentFragment(doc).insert(0, [paragraph('', 'typed')]);
    const target = (contentFragment(doc).get(0) as Y.XmlElement).get(0) as Y.XmlText;
    const random = prng(5);
    const words = makeWords(1_000, random);
    for (let i = 0; i < words.length; i++) target.insert(i, words[i]);
    const state = measureDoc(doc).stateBytes;
    console.log(`[861] typing ${words.length} characters key by key: state ${state} B (${(state / words.length).toFixed(2)} B/char)`);
    expect(state).toBeLessThan(words.length * 1.3);
  });

  it('delivers an initial 50k-word note as updates that each fit the per-update ceiling', () => {
    const built = buildNote({ words: 50_000, blocksPerTransaction: 25 });
    const biggest = Math.max(...built.updates.map(u => u.byteLength));
    const whole = Y.encodeStateAsUpdate(built.doc).byteLength;
    const fresh = new Y.Doc();
    for (const update of built.updates) Y.applyUpdate(fresh, update);
    console.log(`[861] 50k-word note: full state ${kib(whole)} (${whole > DOC_UPDATE_CEILING_BYTES ? 'exceeds' : 'fits'} one ${kib(DOC_UPDATE_CEILING_BYTES)} update); chunked into ${built.updates.length} updates, biggest ${kib(biggest)}`);
    expect(biggest).toBeLessThanOrEqual(DOC_UPDATE_CEILING_BYTES);
    expect(Y.encodeStateAsUpdate(fresh).byteLength).toBe(whole);
    expect(contentFragment(fresh).toString()).toBe(contentFragment(built.doc).toString());
  });

  it('finds how many words fit the state ceiling and one update', () => {
    const wordsPerKiB = (() => {
      const built = buildNote({ words: 50_000 });
      return built.words / (Y.encodeStateAsUpdate(built.doc).byteLength / 1024);
    })();
    console.log(`[861] density: ${wordsPerKiB.toFixed(0)} words per KiB of state; 4 MiB ~ ${((wordsPerKiB * 4096) / 1000).toFixed(0)}k words; 256 KiB ~ ${((wordsPerKiB * 256) / 1000).toFixed(0)}k words in one update`);
    expect(wordsPerKiB).toBeGreaterThan(100);
  });
});

describe('bridge payload viability (spike 861 criterion d)', () => {
  /** The single update (one transaction) a paste of `blocks` 60-word paragraphs produces. */
  function pasteUpdate(blocks: number): Uint8Array {
    const random = prng(31);
    const nextId = sequentialIds('big');
    const doc = createNoteDoc();
    // A random Yjs clientID is a 4- or 5-byte varint, and it is repeated in the origin of every struct of the update, so its width alone moves a ~256 KiB update by about 2 KB: more
    // than the search's tolerance, and it makes size non-monotonic in `blocks`. Pin one 5-byte id so the same input always gives the same bytes.
    doc.clientID = 4_000_000_001;
    const updates = captureUpdates(doc, () => doc.transact(() => contentFragment(doc).insert(0, Array.from({ length: blocks }, () => paragraph(makeWords(60, random), nextId())))));
    return updates[0];
  }

  /** The largest paste update that still fits `target` bytes. */
  function updateNear(target: number): Uint8Array {
    // pasteUpdate pins the Yjs clientID, so the size grows steadily with `blocks` and the search is exact to one paragraph; keep the update that was
    // measured instead of rebuilding it.
    let best = pasteUpdate(1);
    let low = 1;
    let high = 4096;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      const candidate = pasteUpdate(mid);
      if (candidate.byteLength <= target) {
        low = mid;
        best = candidate;
      } else high = mid - 1;
    }
    return best;
  }

  it('round-trips a per-update-ceiling update through base64 unchanged', () => {
    const update = updateNear(DOC_UPDATE_CEILING_BYTES);
    expect(checkUpdateCeiling(update).ok).toBe(true);
    const encoded = updateToBase64(update);
    const decoded = updateFromBase64(encoded);
    expect(decoded).toEqual(update);
    const message = JSON.stringify({ type: 'update', docId: 'x', update: encoded });
    console.log(`[861] bridge: ${kib(update.byteLength)} update -> base64 ${kib(encoded.length)} (x${(encoded.length / update.byteLength).toFixed(2)}), JSON message ${kib(message.length)}`);
    const applied = new Y.Doc();
    Y.applyUpdate(applied, JSON.parse(message).update ? updateFromBase64(JSON.parse(message).update) : update);
    expect(contentFragment(applied).length).toBeGreaterThan(100);
    expect(update.byteLength).toBeGreaterThan(DOC_UPDATE_CEILING_BYTES - 2_000);
  });

  it('round-trips a full state at the state ceiling through base64, timed', () => {
    const built = buildNote({ words: 420_000, seed: 2 });
    const state = Y.encodeStateAsUpdate(built.doc);
    console.log(`[861] bridge: built ${built.words} words, state ${kib(state.byteLength)} (ceiling ${kib(DOC_STATE_CEILING_BYTES)})`);
    const started = performance.now();
    const encoded = updateToBase64(state);
    const encodedMs = performance.now() - started;
    const decodeStart = performance.now();
    const decoded = updateFromBase64(encoded);
    const decodedMs = performance.now() - decodeStart;
    const applyStart = performance.now();
    const doc = new Y.Doc();
    Y.applyUpdate(doc, decoded);
    const applyMs = performance.now() - applyStart;
    console.log(`[861] bridge: ${kib(state.byteLength)} state -> base64 ${kib(encoded.length)}; encode ${encodedMs.toFixed(1)} ms, decode ${decodedMs.toFixed(1)} ms, apply ${applyMs.toFixed(1)} ms`);
    expect(decoded).toEqual(state);
    expect(contentFragment(doc).toString()).toBe(contentFragment(built.doc).toString());
  });
});
