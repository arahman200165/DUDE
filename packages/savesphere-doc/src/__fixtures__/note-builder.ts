import * as Y from 'yjs';
import { InkStore } from '@dude-devtools/savesphere-ink';
import type { PlacedStroke } from '@dude-devtools/savesphere-ink';
import { BLOCK_ID_ATTR, WIKILINK_NODE_NAME, contentFragment, createNoteDoc, inkMapName } from '../doc.js';

/** Deterministic PRNG (mulberry32) so every measurement and fuzz run is reproducible. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SYLLABLES = ['ta', 'ro', 'mi', 'ken', 'ul', 'sa', 'dor', 'be', 'lin', 'ox', 'ver', 'qua', 'nel', 'pri', 'sto', 'ha', 'gu', 'ze', 'cor', 'fan'];

/** Prose-like words (2 to 4 syllables, so about 5.5 characters on average). */
export function makeWords(count: number, random: () => number): string {
  const words: string[] = [];
  for (let i = 0; i < count; i++) {
    const length = 1 + Math.floor(random() * 3);
    let word = '';
    for (let s = 0; s < length; s++) word += SYLLABLES[Math.floor(random() * SYLLABLES.length)];
    words.push(word);
  }
  return words.join(' ');
}

export function sequentialIds(prefix = 'id'): () => string {
  let n = 0;
  return () => `${prefix}${(n++).toString(36).padStart(6, '0')}`;
}

export function paragraph(text: string, id: string, bold = false): Y.XmlElement {
  const p = new Y.XmlElement('paragraph');
  p.setAttribute(BLOCK_ID_ATTR, id);
  const t = new Y.XmlText();
  if (bold && text.length > 12) {
    t.insert(0, text.slice(0, 6));
    t.insert(6, text.slice(6, 12), { bold: {} });
    t.insert(12, text.slice(12));
  } else t.insert(0, text);
  p.insert(0, [t]);
  return p;
}

export function heading(text: string, id: string, level = 2): Y.XmlElement {
  const h = new Y.XmlElement('heading');
  h.setAttribute('level', String(level));
  h.setAttribute(BLOCK_ID_ATTR, id);
  const t = new Y.XmlText();
  t.insert(0, text);
  h.insert(0, [t]);
  return h;
}

export function wikilink(targetItemId: string, label: string, blockId?: string): Y.XmlElement {
  const w = new Y.XmlElement(WIKILINK_NODE_NAME);
  w.setAttribute('targetItemId', targetItemId);
  w.setAttribute('label', label);
  if (blockId) w.setAttribute('blockId', blockId);
  return w;
}

export function bulletList(items: string[], nextId: () => string): Y.XmlElement {
  const list = new Y.XmlElement('bulletList');
  list.insert(0, items.map(text => {
    const item = new Y.XmlElement('listItem');
    item.insert(0, [paragraph(text, nextId())]);
    return item;
  }));
  return list;
}

export function table(rows: number, cols: number, cellWords: number, nextId: () => string, random: () => number): Y.XmlElement {
  const tbl = new Y.XmlElement('table');
  const tableRows: Y.XmlElement[] = [];
  for (let r = 0; r < rows; r++) {
    const row = new Y.XmlElement('tableRow');
    const cells: Y.XmlElement[] = [];
    for (let c = 0; c < cols; c++) {
      const cell = new Y.XmlElement(r === 0 ? 'tableHeader' : 'tableCell');
      cell.insert(0, [paragraph(makeWords(cellWords, random), nextId())]);
      cells.push(cell);
    }
    row.insert(0, cells);
    tableRows.push(row);
  }
  tbl.insert(0, tableRows);
  return tbl;
}

export interface BuildOptions {
  words: number;
  /** Words per paragraph (default 60). */
  paragraphWords?: number;
  /** One heading per this many paragraphs (default 8). */
  headingEvery?: number;
  /** One bullet list (5 items) per this many paragraphs, 0 for none (default 10). */
  listEvery?: number;
  /** Tables of 6x4 cells, one per this many paragraphs, 0 for none (default 0). */
  tableEvery?: number;
  seed?: number;
  /** Blocks per transaction; the note is then built as many updates, like typing and pasting sessions. */
  blocksPerTransaction?: number;
}

export interface BuiltNote {
  doc: Y.Doc;
  words: number;
  blocks: number;
  updates: Uint8Array[];
}

/** Build a realistic note: headings, prose with marks, bullet lists and optional tables, every text block with an ID. */
export function buildNote(options: BuildOptions): BuiltNote {
  const random = prng(options.seed ?? 1);
  const nextId = sequentialIds('b');
  const paragraphWords = options.paragraphWords ?? 60;
  const headingEvery = options.headingEvery ?? 8;
  const listEvery = options.listEvery ?? 10;
  const tableEvery = options.tableEvery ?? 0;
  const perTx = options.blocksPerTransaction ?? 50;
  const doc = createNoteDoc();
  const fragment = contentFragment(doc);
  const updates: Uint8Array[] = [];
  doc.on('update', (update: Uint8Array) => updates.push(update));
  let words = 0;
  let blocks = 0;
  let paragraphs = 0;
  let batch: Y.XmlElement[] = [];
  const flush = (): void => {
    if (batch.length === 0) return;
    const pending = batch;
    batch = [];
    doc.transact(() => fragment.insert(fragment.length, pending));
  };
  const push = (node: Y.XmlElement, wordCount: number, blockCount: number): void => {
    batch.push(node);
    words += wordCount;
    blocks += blockCount;
    if (batch.length >= perTx) flush();
  };
  while (words < options.words) {
    if (paragraphs % headingEvery === 0) {
      const text = makeWords(5, random);
      push(heading(text, nextId()), 5, 1);
    }
    const text = makeWords(paragraphWords, random);
    push(paragraph(text, nextId(), true), paragraphWords, 1);
    paragraphs++;
    if (listEvery > 0 && paragraphs % listEvery === 0) {
      const items = Array.from({ length: 5 }, () => makeWords(8, random));
      push(bulletList(items, nextId), 40, 5);
    }
    if (tableEvery > 0 && paragraphs % tableEvery === 0) {
      const tbl = table(6, 4, 4, nextId, random);
      push(tbl, 96, 24);
    }
  }
  flush();
  return { doc, words, blocks, updates };
}

/** Exchange missing updates both ways until the two documents hold the same state. */
export function sync(a: Y.Doc, b: Y.Doc): void {
  const toB = Y.encodeStateAsUpdate(a, Y.encodeStateVector(b));
  const toA = Y.encodeStateAsUpdate(b, Y.encodeStateVector(a));
  Y.applyUpdate(b, toB);
  Y.applyUpdate(a, toA);
}

export function replicate(doc: Y.Doc): Y.Doc {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  return copy;
}

/** An `inkBlock` atom (editor schema 2). */
export function inkBlockNode(id: string, height = 240, paper: 'none' | 'ruled' | 'grid' | 'dotted' = 'none'): Y.XmlElement {
  const el = new Y.XmlElement('inkBlock');
  el.setAttribute(BLOCK_ID_ATTR, id);
  el.setAttribute('height', height as unknown as string);
  el.setAttribute('paper', paper);
  return el;
}

/** An `image` atom (editor schema 2). */
export function imageNode(id: string, sha256: string, alt = '', width = 480): Y.XmlElement {
  const el = new Y.XmlElement('image');
  el.setAttribute(BLOCK_ID_ATTR, id);
  el.setAttribute('sha256', sha256);
  el.setAttribute('alt', alt);
  el.setAttribute('width', width as unknown as string);
  return el;
}

/** A short synthetic pen stroke: `n` points on a line starting at (x, y). */
export function penStroke(id: string, x = 10, y = 10, n = 12, color = 'auto'): PlacedStroke {
  const points = Array.from({ length: n }, (_, i) => ({ x: x + i * 6, y: y + Math.sin(i / 2) * 8, t: i * 8, pressure: 0.5, tilt: 0.7, orientation: 3.9 }));
  return { id, tool: 'pen', brush: 'pressure-pen', size: 2.4, color, startTime: 1000, points };
}

/** Write strokes into the ink map of a block (`ink:<blockId>`). */
export function addInk(doc: Y.Doc, blockId: string, strokes: readonly PlacedStroke[]): InkStore {
  const store = new InkStore(doc, { container: inkMapName(blockId) });
  store.addMany(strokes);
  return store;
}
