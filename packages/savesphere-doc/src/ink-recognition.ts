import * as Y from 'yjs';
import { InkStore, applyToPoint, matrixFromField, type Matrix } from '@dude-devtools/savesphere-ink';
import {
  RECOGNITION_LIMITS,
  RECOGNITION_SOURCES,
  recognitionText,
  sanitizeRecognizedInk,
  type DecodedStrokeSet,
  type InkRecognitionRecord,
  type RecognitionLine,
  type RecognitionSource,
  type RecognitionStroke,
} from '@dude-devtools/savesphere';
import { INK_BLOCK_NODE_NAME, INK_RECOGNITION_PREFIX, inkMapName, recognitionMapName } from './doc.js';
import { atomBlocks } from './ink.js';

export type { DecodedStrokeSet, InkRecognitionRecord, RecognitionLine, RecognitionStroke } from '@dude-devtools/savesphere';

/**
 * The handwriting-recognition record of an ink container (32-SS4, Milestone 973, PD-224).
 *
 * Where it lives: a root `Y.Map` named `inktext:<blockId>` (`recognitionMapName`) of the note's own `Y.Doc`, beside the strokes map `ink:<blockId>`, never inside the `Y.XmlFragment`. The container is
 * an `inkBlock` or an `image` (whose overlay is a stroke container). The record is owner content: it syncs and merges like the strokes, and the extractor turns it into an `ink` passage, so every replica
 * indexes handwriting offline. Keys of the map (plain JSON-safe values, last writer wins per key): `lines` (`{text, strokeIds}[]`), `engine`, `engineVersion`, `language`, `strokeHash`, `recognizedAt`,
 * optional `confidence`, `source`.
 *
 * Staleness: a record is stale when its `strokeHash` differs from `inkStrokeSetHash` of the container's strokes now. The hash covers the sorted stroke IDs, each stroke's immutable data blob
 * (tool, brush, size, start time, points) and each stroke's transform; colour and shape hint are not covered. So a new stroke, an erase (whole or partial), a paste and **a move or resize
 * (a transform) all make a record stale**, a recolour does not, and a move that is exactly undone makes it fresh again. A container with no strokes is never stale unless it still has a record
 * (then it is stale until the scheduler clears it). A stale record is still indexed: stale text is better than none.
 */

/** The origin the scheduler and device engines write records with. Not tracked by any `Y.UndoManager`, so recognition never creates an undo step. The Hub writes with its own (`hub-origin`) origin. */
export const INK_RECOGNITION_ORIGIN: unknown = Object.freeze({ kind: 'savesphere:ink-recognition' });

// ---- the stroke-set hash ----------------------------------------------------------------------------------------------------------------------------------------

/** Bytes of the hash input are fed through this; 64-bit FNV-1a done in two 32-bit halves, so it is synchronous, allocation-free per byte and identical on every host. NOT cryptographic. */
class Fnv1a64 {
  private hi = 0xcbf29ce4;
  private lo = 0x84222325;
  private readonly scratch = new DataView(new ArrayBuffer(8));

  byte(b: number): void {
    const lo = (this.lo ^ b) >>> 0;
    const product = lo * 0x1b3; // below 2^41: exact in a double
    const carry = Math.floor(product / 0x100000000);
    // The 64-bit prime is 2^40 + 0x1b3; 2^40 times the low half lands in the high half shifted by 8 bits.
    this.hi = (this.hi * 0x1b3 + lo * 0x100 + carry) % 0x100000000;
    this.lo = product >>> 0;
  }

  bytes(data: Uint8Array): void {
    for (let i = 0; i < data.length; i++) this.byte(data[i]!);
  }

  u32(value: number): void {
    this.byte(value & 0xff);
    this.byte((value >>> 8) & 0xff);
    this.byte((value >>> 16) & 0xff);
    this.byte((value >>> 24) & 0xff);
  }

  f64(value: number): void {
    this.scratch.setFloat64(0, value + 0, true); // `+ 0` turns -0 into 0
    for (let i = 0; i < 8; i++) this.byte(this.scratch.getUint8(i));
  }

  text(value: string): void {
    const encoded = new TextEncoder().encode(value);
    this.u32(encoded.length);
    this.bytes(encoded);
  }

  hex(): string {
    return this.hi.toString(16).padStart(8, '0') + this.lo.toString(16).padStart(8, '0');
  }
}

/** The hash `strokeHash` holds: the version byte 1, the count, then per stroke (sorted by ID) the ID, the data blob and the transform (identity and absent hash the same). */
const HASH_VERSION = 1;

/** The 64-bit FNV-1a of arbitrary bytes as 16 lowercase hex digits. Exported for the specs and for hosts that must reproduce the hash from raw bytes. Not cryptographic. */
export function fnv1a64Hex(data: Uint8Array): string {
  const h = new Fnv1a64();
  h.bytes(data);
  return h.hex();
}

/**
 * The stable hash of the stroke set of one container, read straight from its strokes `Y.Map` (PD-219 layout: per stroke ID a nested map with `d`, the immutable data blob, and `x`, the transform).
 * 16 lowercase hex digits of a 64-bit FNV-1a over the sorted stroke IDs, data bytes and normalized transforms. It is synchronous and pure, so the Hub, the web editor, the Android WebView and the
 * Windows renderer compute the same value for the same strokes. It detects change, it does not resist an adversary: **it is not a cryptographic hash.**
 */
export function inkStrokeSetHash(strokes: Y.Map<Y.Map<unknown>>): string {
  const ids = [...strokes.keys()].sort();
  const h = new Fnv1a64();
  h.byte(HASH_VERSION);
  h.u32(ids.length);
  for (const id of ids) {
    const entry = strokes.get(id);
    const d = entry?.get('d');
    h.text(id);
    if (d instanceof Uint8Array) {
      h.u32(d.length);
      h.bytes(d);
    } else h.u32(0xffffffff);
    const m = matrixFromField(entry?.get('x') as number[] | undefined);
    const identity = m === undefined || (m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1 && m[4] === 0 && m[5] === 0);
    if (identity) h.byte(0);
    else {
      h.byte(1);
      for (const v of m) h.f64(v);
    }
  }
  return h.hex();
}

/** The hash of the strokes of one container of the document now (the empty set has a hash too). */
export function currentStrokeHash(doc: Y.Doc, blockId: string): string {
  return inkStrokeSetHash(doc.getMap<Y.Map<unknown>>(inkMapName(blockId)));
}

// ---- reading ----------------------------------------------------------------------------------------------------------------------------------------------------

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function boundedString(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : undefined;
}

/** Validate what a replica wrote into a record map: any field of the wrong type, or a record without text lines of strings, is no record at all. Lines are re-bounded by the same limits as a write. */
function parseRecord(map: Y.Map<unknown>): InkRecognitionRecord | undefined {
  if (map.size === 0) return undefined;
  const engine = boundedString(map.get('engine'), RECOGNITION_LIMITS.maxEngineChars);
  const engineVersion = boundedString(map.get('engineVersion'), RECOGNITION_LIMITS.maxEngineVersionChars);
  const language = boundedString(map.get('language'), 16);
  const strokeHash = map.get('strokeHash');
  const recognizedAt = map.get('recognizedAt');
  const source = map.get('source');
  const rawLines = map.get('lines');
  if (engine === undefined || engineVersion === undefined || language === undefined) return undefined;
  if (typeof strokeHash !== 'string' || !/^[0-9a-f]{16}$/.test(strokeHash)) return undefined;
  if (!isFiniteNumber(recognizedAt) || recognizedAt < 0) return undefined;
  if (typeof source !== 'string' || !(RECOGNITION_SOURCES as readonly string[]).includes(source)) return undefined;
  if (!Array.isArray(rawLines)) return undefined;
  const lines: Array<{ text: string; strokeIds?: string[] }> = [];
  for (const raw of rawLines.slice(0, RECOGNITION_LIMITS.maxLines)) {
    if (typeof raw !== 'object' || raw === null || typeof (raw as { text?: unknown }).text !== 'string') return undefined;
    const ids = (raw as { strokeIds?: unknown }).strokeIds;
    lines.push({ text: (raw as { text: string }).text, strokeIds: Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [] });
  }
  const confidence = map.get('confidence');
  const record: InkRecognitionRecord = {
    lines: sanitizeRecognizedInk({ lines }).lines,
    engine,
    engineVersion,
    language,
    strokeHash,
    recognizedAt,
    source: source as RecognitionSource,
  };
  if (isFiniteNumber(confidence) && confidence >= 0 && confidence <= 1) record.confidence = confidence;
  return record;
}

/** The container's recognition record, or undefined when it has none (or a malformed one, which counts as none). Never creates the map. */
export function readRecord(doc: Y.Doc, blockId: string): InkRecognitionRecord | undefined {
  const name = recognitionMapName(blockId);
  if (!doc.share.has(name)) return undefined;
  return parseRecord(doc.getMap<unknown>(name));
}

/** The text a record contributes to search: its lines joined with a newline. Empty when it recognized nothing. */
export function recordText(record: InkRecognitionRecord): string {
  return recognitionText(record.lines);
}

// ---- containers and staleness -----------------------------------------------------------------------------------------------------------------------------------

export interface InkContainer {
  blockId: string;
  kind: 'ink-block' | 'image-overlay';
  element: Y.XmlElement;
}

/** The live ink containers of the content (`inkBlock` and `image` atoms with a block ID), in document order. */
export function inkContainers(doc: Y.Doc): InkContainer[] {
  const out: InkContainer[] = [];
  for (const { element, blockId } of atomBlocks(doc)) {
    if (blockId !== undefined) out.push({ blockId, kind: element.nodeName === INK_BLOCK_NODE_NAME ? 'ink-block' : 'image-overlay', element });
  }
  return out;
}

function liveContainer(doc: Y.Doc, blockId: string): InkContainer | undefined {
  return inkContainers(doc).find((c) => c.blockId === blockId);
}

function strokeCount(doc: Y.Doc, blockId: string): number {
  const name = inkMapName(blockId);
  return doc.share.has(name) ? doc.getMap(name).size : 0;
}

function staleFor(doc: Y.Doc, blockId: string): boolean {
  const record = readRecord(doc, blockId);
  if (strokeCount(doc, blockId) === 0) return record !== undefined;
  return record === undefined || record.strokeHash !== currentStrokeHash(doc, blockId);
}

/** True when the container exists and its record is missing or does not cover its current strokes (see the module note for what changes the hash). A container that is gone is never stale. */
export function isRecordStale(doc: Y.Doc, blockId: string): boolean {
  return liveContainer(doc, blockId) !== undefined && staleFor(doc, blockId);
}

export interface StaleContainer {
  blockId: string;
  kind: 'ink-block' | 'image-overlay';
  strokes: number;
  /** The record that no longer matches, when there is one (its `recognizedAt` says how old it is). */
  record: InkRecognitionRecord | undefined;
}

/** Every live container whose record is missing or stale (the Hub fallback's scan and the scheduler's first pass), in document order. */
export function staleContainers(doc: Y.Doc): StaleContainer[] {
  const out: StaleContainer[] = [];
  for (const c of inkContainers(doc)) {
    if (staleFor(doc, c.blockId)) out.push({ blockId: c.blockId, kind: c.kind, strokes: strokeCount(doc, c.blockId), record: readRecord(doc, c.blockId) });
  }
  return out;
}

// ---- engine input -----------------------------------------------------------------------------------------------------------------------------------------------

export interface RecognitionInput {
  blockId: string;
  /** The strokes in drawing order, with each stroke's transform applied, and the writing-area size. */
  strokes: DecodedStrokeSet;
  /** `inkStrokeSetHash` of exactly these strokes: put it into the record you write for this input. */
  strokeHash: string;
}

const EXTENT_PAD = 8;
/** The width an `inkBlock` is assumed to have when the document alone is asked (the real width is the editor's layout width; the scheduler can pass it). */
export const INK_RECOGNITION_MIN_WIDTH = 800;

/**
 * The strokes of a container as an engine takes them (transforms applied, container coordinates), the writing-area size and the hash of exactly that stroke set. The size comes from the
 * document: an `inkBlock` is as high as its `height` attribute or its strokes and at least `INK_RECOGNITION_MIN_WIDTH` wide; an image overlay covers the strokes' extent. A host that knows the
 * rendered width passes it as `width`. Undefined when the container does not exist.
 */
export function recognitionInputOf(doc: Y.Doc, blockId: string, options: { width?: number } = {}): RecognitionInput | undefined {
  const container = liveContainer(doc, blockId);
  if (!container) return undefined;
  const map = doc.getMap<Y.Map<unknown>>(inkMapName(blockId));
  const strokeHash = inkStrokeSetHash(map);
  const placed = new InkStore(doc, { container: map }).strokes();
  const strokes: RecognitionStroke[] = [];
  let maxX = 0;
  let maxY = 0;
  for (const stroke of placed) {
    const m: Matrix | undefined = stroke.transform;
    const x: number[] = [];
    const y: number[] = [];
    const t: number[] = [];
    const pressure: number[] = [];
    for (const p of stroke.points) {
      const [px, py] = m ? applyToPoint(m, p.x, p.y) : [p.x, p.y];
      x.push(px);
      y.push(py);
      t.push(p.t);
      pressure.push(p.pressure);
      if (px > maxX) maxX = px;
      if (py > maxY) maxY = py;
    }
    strokes.push({ id: stroke.id, x, y, t, pressure, startTime: stroke.startTime });
  }
  const isInk = container.kind === 'ink-block';
  const attrHeight = Number(container.element.getAttribute('height'));
  const height = Math.max(1, Math.ceil(Math.max(maxY + EXTENT_PAD, isInk && Number.isFinite(attrHeight) ? attrHeight : 0)));
  const width = Math.max(isInk ? (options.width ?? INK_RECOGNITION_MIN_WIDTH) : 1, Math.ceil(maxX + EXTENT_PAD));
  return { blockId, strokes: { strokes, width, height }, strokeHash };
}

// ---- writing ----------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * What `writeRecord` answered. `stale-input`: the record's hash does not match the container's strokes now (they changed while the engine ran), nothing was written. `no-container`: the block is gone.
 * `invalid`: the record broke a bound (engine, language, hash format, time, source).
 */
export type WriteRecordResult = 'written' | 'stale-input' | 'no-container' | 'invalid';

/**
 * Write the record of a container in one transaction, replacing the previous one. Refuses (`stale-input`) when `record.strokeHash` is not the hash of the container's CURRENT strokes, so a slow
 * engine can never overwrite the document with text for strokes that were erased or moved meanwhile. Lines are re-sanitized (bounded, stroke IDs limited to the container's strokes). The
 * default origin is `INK_RECOGNITION_ORIGIN`; the Hub passes its own.
 */
export function writeRecord(doc: Y.Doc, blockId: string, record: InkRecognitionRecord, origin: unknown = INK_RECOGNITION_ORIGIN): WriteRecordResult {
  if (!liveContainer(doc, blockId)) return 'no-container';
  if (
    boundedString(record.engine, RECOGNITION_LIMITS.maxEngineChars) === undefined ||
    boundedString(record.engineVersion, RECOGNITION_LIMITS.maxEngineVersionChars) === undefined ||
    boundedString(record.language, 16) === undefined ||
    !/^[0-9a-f]{16}$/.test(record.strokeHash) ||
    !isFiniteNumber(record.recognizedAt) ||
    record.recognizedAt < 0 ||
    !(RECOGNITION_SOURCES as readonly string[]).includes(record.source)
  ) {
    return 'invalid';
  }
  if (record.strokeHash !== currentStrokeHash(doc, blockId)) return 'stale-input';
  const known = new Set(doc.getMap(inkMapName(blockId)).keys());
  const lines: RecognitionLine[] = sanitizeRecognizedInk({ lines: record.lines }, known).lines;
  const map = doc.getMap<unknown>(recognitionMapName(blockId));
  doc.transact(() => {
    map.set('lines', lines);
    map.set('engine', record.engine);
    map.set('engineVersion', record.engineVersion);
    map.set('language', record.language);
    map.set('strokeHash', record.strokeHash);
    map.set('recognizedAt', Math.round(record.recognizedAt));
    // Always written (null means none): deleting an absent key writes nothing, so after a merge a concurrent writer's confidence would sit next to THIS writer's lines.
    map.set('confidence', isFiniteNumber(record.confidence) && record.confidence >= 0 && record.confidence <= 1 ? record.confidence : null);
    map.set('source', record.source);
  }, origin);
  return 'written';
}

/** Remove the container's record (its strokes are all gone, or the owner asked to forget the text). Returns whether anything was removed; writes nothing otherwise. */
export function clearRecord(doc: Y.Doc, blockId: string, origin: unknown = INK_RECOGNITION_ORIGIN): boolean {
  const name = recognitionMapName(blockId);
  if (!doc.share.has(name)) return false;
  const map = doc.getMap<unknown>(name);
  if (map.size === 0) return false;
  doc.transact(() => map.clear(), origin);
  return true;
}

// ---- size accounting --------------------------------------------------------------------------------------------------------------------------------------------

export interface RecognitionUsage {
  records: number;
  /** The JSON length of the stored values: what the records add to the state, to within Yjs's per-item overhead. */
  bytes: number;
}

/** The recognition records of the document and what they weigh (orphaned ones included, they occupy state until collected). The bytes are already part of `measureDoc().stateBytes`. */
export function measureRecognition(doc: Y.Doc): RecognitionUsage {
  const usage: RecognitionUsage = { records: 0, bytes: 0 };
  for (const name of doc.share.keys()) {
    if (!name.startsWith(INK_RECOGNITION_PREFIX)) continue;
    const map = doc.getMap<unknown>(name);
    if (map.size === 0) continue;
    usage.records++;
    usage.bytes += JSON.stringify(map.toJSON()).length;
  }
  return usage;
}
