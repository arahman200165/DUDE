/**
 * The Yjs ink store (PD-219). One `Y.Map` per ink container, keyed by stroke ID. Each entry is a nested `Y.Map`:
 *
 *   d  Uint8Array  immutable: the header (tool, brush, size, start time) and the codec blob (written once)
 *   c  string      colour (absent means `auto`, the theme foreground)
 *   x  number[]    transform (absent means identity): two numbers for a translation, else six
 *   h  string      shape hint of a snapped stroke (immutable)
 *
 * Erasing a stroke deletes its key. Everything else is a field write on the entry, so a move or a recolour of an
 * erased stroke is a no-op by construction, and a move and a recolour of one stroke both survive a merge.
 *
 * The document must keep `gc` on (the default): a Yjs deletion frees the erased stroke's binary content only then.
 */
import * as Y from 'yjs';
import { DEFAULT_CODEC_OPTIONS, type CodecOptions } from './codec.js';
import { INK_LIMITS } from './constants.js';
import { isInkColor } from './color.js';
import { chunkItems, InkLimitError, inkStatus, measureInkMap, splitStroke, strokeCost, type InkStatus, type InkUsage } from './limits.js';
import { matrixFromField, matrixToField, multiply } from './matrix.js';
import { packStrokeData, unpackStrokeData } from './stroke-data.js';
import type { Matrix, PlacedStroke, ShapeKind } from './types.js';

const SHAPES: readonly ShapeKind[] = ['line', 'arrow', 'rectangle', 'ellipse', 'triangle'];

export interface InkStoreOptions {
  /** The container: a map name in the doc (default `ink`) or the `Y.Map` itself. */
  container?: string | Y.Map<Y.Map<unknown>>;
  codec?: Readonly<CodecOptions>;
  /** Ink bytes of the note's other containers, so the per-note byte limit is checked across them. */
  otherInkBytes?: () => number;
  /** Names the extra pieces when a stroke over the point limit is split. Without it, such a stroke is rejected. */
  newId?: () => string;
  /** The origin of every transaction this store writes, so a `Y.UndoManager` can track exactly the local ink edits (default: none). */
  origin?: unknown;
}

export class InkStore {
  readonly doc: Y.Doc;
  readonly map: Y.Map<Y.Map<unknown>>;
  private readonly codec: Readonly<CodecOptions>;
  private readonly otherInkBytes: () => number;
  private readonly newId: (() => string) | undefined;
  private readonly origin: unknown;
  private readonly decoded = new Map<string, { d: Uint8Array; stroke: Omit<PlacedStroke, 'color' | 'transform' | 'shape'> }>();

  constructor(doc: Y.Doc, options: InkStoreOptions = {}) {
    if (!doc.gc) throw new Error('ink store: the document must keep garbage collection on (gc: true)');
    this.doc = doc;
    const c = options.container ?? 'ink';
    this.map = typeof c === 'string' ? doc.getMap<Y.Map<unknown>>(c) : c;
    this.codec = options.codec ?? DEFAULT_CODEC_OPTIONS;
    this.otherInkBytes = options.otherInkBytes ?? (() => 0);
    this.newId = options.newId;
    this.origin = options.origin;
  }

  get size(): number {
    return this.map.size;
  }
  has(id: string): boolean {
    return this.map.has(id);
  }
  ids(): string[] {
    return Array.from(this.map.keys());
  }

  usage(): InkUsage {
    return measureInkMap(this.map);
  }
  /** The container against the limits; `full` means the editor should offer a new ink block. */
  status(): InkStatus {
    return inkStatus(this.usage(), this.otherInkBytes());
  }

  private entry(s: PlacedStroke, data: Uint8Array): Y.Map<unknown> {
    const e = new Y.Map<unknown>();
    e.set('d', data);
    if (s.color && s.color !== 'auto') e.set('c', s.color);
    if (s.transform) e.set('x', matrixToField(s.transform));
    if (s.shape) e.set('h', s.shape);
    return e;
  }

  private validate(s: PlacedStroke): void {
    if (!s.id) throw new Error('ink store: a stroke needs an id');
    if (s.color && !isInkColor(s.color)) throw new Error('ink store: colour must be auto, #rrggbb or #rrggbbaa');
    if (s.shape && !SHAPES.includes(s.shape)) throw new Error('ink store: unknown shape hint');
    if (s.transform && !s.transform.every(Number.isFinite)) throw new Error('ink store: transform must be finite');
  }

  /** Expand over-long strokes, pack everything and check the limits against the net change. Throws `InkLimitError`. */
  private prepare(list: readonly PlacedStroke[], replacing = 0, replacingBytes = 0): { stroke: PlacedStroke; data: Uint8Array }[] {
    const expanded: PlacedStroke[] = [];
    for (const s of list) {
      this.validate(s);
      if (s.points.length > INK_LIMITS.maxPointsPerStroke) {
        const newId = this.newId;
        if (!newId) throw new InkLimitError('points', `ink store: a stroke is limited to ${INK_LIMITS.maxPointsPerStroke} points; split it or give the store a newId`);
        let n = 0;
        for (const piece of splitStroke(s, () => newId())) expanded.push({ ...piece, transform: s.transform, shape: n++ === 0 ? s.shape : undefined });
      } else expanded.push(s);
    }
    const packed = expanded.map((stroke) => ({ stroke, data: packStrokeData(stroke, this.codec) }));
    const usage = this.usage();
    const strokes = usage.strokes - replacing + packed.length;
    const bytes = usage.bytes - replacingBytes + packed.reduce((a, p) => a + strokeCost(p.data.length), 0) + this.otherInkBytes();
    if (strokes > INK_LIMITS.maxStrokesPerContainer) throw new InkLimitError('strokes', `ink store: a container holds at most ${INK_LIMITS.maxStrokesPerContainer} strokes`);
    if (bytes > INK_LIMITS.maxInkBytesPerNote) throw new InkLimitError('bytes', `ink store: a note holds at most ${INK_LIMITS.maxInkBytesPerNote} bytes of ink`);
    return packed;
  }

  private write(packed: { stroke: PlacedStroke; data: Uint8Array }[], before?: () => void): void {
    const chunks = chunkItems(packed, INK_LIMITS.pasteChunk, (p) => p.data.length);
    chunks.forEach((chunk, i) => {
      this.doc.transact(() => {
        if (i === 0) before?.();
        for (const p of chunk) this.map.set(p.stroke.id, this.entry(p.stroke, p.data));
      }, this.origin);
    });
    if (chunks.length === 0 && before) this.doc.transact(before, this.origin);
  }

  /** Add a finished stroke (one transaction, one small update). Returns the IDs written (several when the stroke was split). */
  add(stroke: PlacedStroke): string[] {
    return this.addMany([stroke]);
  }

  /** Add many strokes (paste, import): transactions of at most 400 strokes. Returns the IDs written. */
  addMany(list: readonly PlacedStroke[]): string[] {
    const packed = this.prepare(list);
    this.write(packed);
    return packed.map((p) => p.stroke.id);
  }

  /** Whole-stroke erase: deletes the keys. */
  erase(ids: readonly string[]): void {
    this.doc.transact(() => {
      for (const id of ids) this.map.delete(id);
    }, this.origin);
  }

  /**
   * Partial erase: delete the original and add the surviving pieces under new IDs in one transaction. A no-op when the
   * original is already gone (a concurrent erase must not be undone by a piece). Returns the IDs written.
   */
  partialErase(id: string, pieces: readonly PlacedStroke[]): string[] {
    if (!this.map.has(id)) return [];
    if (pieces.some((p) => p.id === id)) throw new Error('ink store: a partial-erase piece needs a new id');
    const old = this.map.get(id)!.get('d');
    const oldBytes = old instanceof Uint8Array ? strokeCost(old.length) : 0;
    const packed = this.prepare(pieces, 1, oldBytes);
    this.write(packed, () => this.map.delete(id));
    return packed.map((p) => p.stroke.id);
  }

  /**
   * Lasso move, resize or rotate: composes `m` with each stroke's transform and writes only the transform field, never the
   * points. A no-op for erased strokes. Written in transactions of at most 500 strokes.
   */
  transform(ids: readonly string[], m: Readonly<Matrix>): void {
    if (!m.every(Number.isFinite) || Math.abs(m[0] * m[3] - m[1] * m[2]) < 1e-12) throw new Error('ink store: the transform must be finite and invertible');
    for (const chunk of chunkItems(ids, INK_LIMITS.transformChunk)) {
      this.doc.transact(() => {
        for (const id of chunk) {
          const e = this.map.get(id);
          if (!e) continue;
          const cur = matrixFromField(e.get('x') as number[] | undefined) ?? [1, 0, 0, 1, 0, 0];
          e.set('x', matrixToField(multiply(cur, m)));
        }
      }, this.origin);
    }
  }

  /** Recolour strokes (`auto`, `#rrggbb` or `#rrggbbaa`). A no-op for erased strokes. Written in transactions of at most 500 strokes. */
  recolour(ids: readonly string[], color: string): void {
    if (!isInkColor(color)) throw new Error('ink store: colour must be auto, #rrggbb or #rrggbbaa');
    for (const chunk of chunkItems(ids, INK_LIMITS.transformChunk)) {
      this.doc.transact(() => {
        for (const id of chunk) {
          const e = this.map.get(id);
          if (e) e.set('c', color);
        }
      }, this.origin);
    }
  }

  /** Decode one stroke. Throws for an entry whose data is corrupt; returns undefined when there is no such stroke. */
  get(id: string): PlacedStroke | undefined {
    const e = this.map.get(id);
    if (!e) return undefined;
    const d = e.get('d');
    if (!(d instanceof Uint8Array)) return undefined;
    let cached = this.decoded.get(id);
    if (!cached || cached.d !== d) {
      const u = unpackStrokeData(d);
      cached = { d, stroke: { id, tool: u.tool, brush: u.brush, size: u.size, startTime: u.startTime, points: u.points } };
      this.decoded.set(id, cached);
    }
    const out: PlacedStroke = { ...cached.stroke, color: (e.get('c') as string | undefined) ?? 'auto' };
    const x = matrixFromField(e.get('x') as number[] | undefined);
    if (x) out.transform = x;
    const h = e.get('h');
    if (typeof h === 'string' && SHAPES.includes(h as ShapeKind)) out.shape = h as ShapeKind;
    return out;
  }

  /**
   * All strokes in drawing order (start time, then ID). Entries that cannot be decoded are skipped. The `points` array of
   * an unchanged stroke is the same object on every call, which the renderer uses as its cache key.
   */
  strokes(): PlacedStroke[] {
    const out: PlacedStroke[] = [];
    for (const id of this.map.keys()) {
      try {
        const s = this.get(id);
        if (s) out.push(s);
      } catch {
        // a corrupt entry is not drawable; it stays in the document untouched
      }
    }
    for (const id of this.decoded.keys()) if (!this.map.has(id)) this.decoded.delete(id);
    out.sort((a, b) => a.startTime - b.startTime || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return out;
  }

  /** A canonical, order-independent snapshot for equality checks: id to the data bytes (hex), colour, transform and hint. */
  snapshot(): Record<string, { d: string; c: string | null; x: number[] | null; h: string | null }> {
    const out: Record<string, { d: string; c: string | null; x: number[] | null; h: string | null }> = {};
    for (const id of Array.from(this.map.keys()).sort()) {
      const e = this.map.get(id)!;
      const d = e.get('d');
      out[id] = {
        d: d instanceof Uint8Array ? Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('') : '',
        c: (e.get('c') as string | undefined) ?? null,
        x: (e.get('x') as number[] | undefined) ?? null,
        h: (e.get('h') as string | undefined) ?? null,
      };
    }
    return out;
  }
}
