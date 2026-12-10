/**
 * Canvas document model (PD-233 candidate). A Y.Map "elements" keyed by element ID; each entry is a nested Y.Map so that
 * every field merges on its own (a move and a restyle of one element both survive) and a write to a deleted element is a
 * no-op by construction (delete wins over move, as for ink strokes, PD-219).
 *
 *   k   kind: ink | text | shape | connector | image | card | frame
 *   z   fractional z-index (string, `fractional-indexing`); ties between replicas break on the element ID
 *   x   transform: [e,f] (pure translation) or [a,b,c,d,e,f]; absent = identity
 *   w,h size in element units (non-ink)
 *   s   style object (whole-object last-writer-wins)
 *   d   data. ink: the PD-219 stroke blob (Uint8Array, ink spike codec). shape/image/card: plain object
 *   c   ink colour (absent = 'auto')
 *   p   frame parent ID (optional)
 *   f   text: Y.XmlFragment (edited by a Tiptap instance)
 *   ba / bb  connector start / end binding {id} (element ID) -- separate keys so rebinding both ends merges
 *   pa / pb  connector free end points [x,y] used while an end is unbound or its target is gone
 */
import * as Y from 'yjs';
import { generateKeyBetween, generateNKeysBetween } from 'fractional-indexing';
import { packStrokeData, unpackStrokeData, type Matrix } from '../../ink/src/store.ts';
import type { InkPoint, Stroke } from '../../ink/src/types.ts';

export type Kind = 'ink' | 'text' | 'shape' | 'connector' | 'image' | 'card' | 'frame';
export const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

export interface ElementSpec {
  id: string;
  kind: Kind;
  z: string;
  x?: number[];
  w?: number;
  h?: number;
  s?: Record<string, unknown>;
  d?: unknown;
  c?: string;
  p?: string;
  text?: string;
  ba?: string;
  bb?: string;
  pa?: [number, number];
  pb?: [number, number];
}

export function toMatrix(x: number[] | undefined): Matrix {
  if (!x) return IDENTITY;
  return x.length === 2 ? [1, 0, 0, 1, x[0]!, x[1]!] : (x as Matrix);
}
export function mul(m: Matrix, n: Matrix): Matrix {
  // apply m first, then n
  return [n[0] * m[0] + n[2] * m[1], n[1] * m[0] + n[3] * m[1], n[0] * m[2] + n[2] * m[3], n[1] * m[2] + n[3] * m[3], n[0] * m[4] + n[2] * m[5] + n[4], n[1] * m[4] + n[3] * m[5] + n[5]];
}
export function invert(m: Matrix): Matrix {
  const det = m[0] * m[3] - m[1] * m[2];
  const a = m[3] / det, b = -m[1] / det, c = -m[2] / det, d = m[0] / det;
  return [a, b, c, d, -(a * m[4] + c * m[5]), -(b * m[4] + d * m[5])];
}

export function fillFragment(frag: Y.XmlFragment, text: string): void {
  const paras = text.split('\n').map((line) => {
    const p = new Y.XmlElement('paragraph');
    if (line) p.insert(0, [new Y.XmlText(line)]);
    return p;
  });
  frag.insert(0, paras);
}
export function fragmentText(frag: Y.XmlFragment): string {
  const out: string[] = [];
  frag.forEach((n) => {
    if (n instanceof Y.XmlElement) {
      let s = '';
      n.forEach((t) => {
        if (t instanceof Y.XmlText) s += t.toString().replace(/<[^>]*>/g, '');
      });
      out.push(s);
    }
  });
  return out.join('\n');
}

/** Order by (z, id): total and identical on every replica. */
export function cmpZ(az: string, aid: string, bz: string, bid: string): number {
  return az < bz ? -1 : az > bz ? 1 : aid < bid ? -1 : aid > bid ? 1 : 0;
}

export class CanvasDoc {
  readonly doc: Y.Doc;
  readonly els: Y.Map<Y.Map<unknown>>;
  constructor(doc: Y.Doc = new Y.Doc()) {
    this.doc = doc; // gc stays true (default): erased ink binary is freed (ink spike section 3)
    this.els = doc.getMap<Y.Map<unknown>>('elements');
  }
  get size(): number {
    return this.els.size;
  }
  has(id: string): boolean {
    return this.els.has(id);
  }

  static entry(spec: ElementSpec): Y.Map<unknown> {
    const e = new Y.Map<unknown>();
    e.set('k', spec.kind);
    e.set('z', spec.z);
    if (spec.x) e.set('x', spec.x);
    if (spec.w !== undefined) e.set('w', spec.w);
    if (spec.h !== undefined) e.set('h', spec.h);
    if (spec.s) e.set('s', spec.s);
    if (spec.d !== undefined) e.set('d', spec.d);
    if (spec.c) e.set('c', spec.c);
    if (spec.p) e.set('p', spec.p);
    if (spec.ba) e.set('ba', { id: spec.ba });
    if (spec.bb) e.set('bb', { id: spec.bb });
    if (spec.pa) e.set('pa', spec.pa);
    if (spec.pb) e.set('pb', spec.pb);
    if (spec.kind === 'text') {
      const f = new Y.XmlFragment();
      e.set('f', f); // must be integrated before it is filled
    }
    return e;
  }

  /** Add elements in one transaction (a text element's fragment is filled after integration). */
  addMany(specs: ElementSpec[]): void {
    this.doc.transact(() => {
      for (const s of specs) {
        const e = CanvasDoc.entry(s);
        this.els.set(s.id, e);
        if (s.kind === 'text' && s.text) fillFragment(e.get('f') as Y.XmlFragment, s.text);
      }
    });
  }
  add(spec: ElementSpec): void {
    this.addMany([spec]);
  }
  addInk(id: string, stroke: Pick<Stroke, 'tool' | 'brush' | 'size' | 'startTime' | 'points' | 'color'>, z: string, x?: number[]): ElementSpec {
    const spec: ElementSpec = { id, kind: 'ink', z, d: packStrokeData(stroke), c: stroke.color && stroke.color !== 'auto' ? stroke.color : undefined, x };
    this.add(spec);
    return spec;
  }

  erase(ids: string[]): void {
    this.doc.transact(() => {
      for (const id of ids) this.els.delete(id);
    });
  }
  /** Translate; writes only `x`, composed with the current one. No-op for deleted elements. */
  move(ids: string[], dx: number, dy: number): void {
    this.transform(ids, [1, 0, 0, 1, dx, dy]);
  }
  transform(ids: string[], m: Matrix): void {
    this.doc.transact(() => {
      for (const id of ids) {
        const e = this.els.get(id);
        if (!e) continue;
        const n = mul(toMatrix(e.get('x') as number[] | undefined), m);
        e.set('x', n[0] === 1 && n[1] === 0 && n[2] === 0 && n[3] === 1 ? [n[4], n[5]] : n);
      }
    });
  }
  setStyle(id: string, patch: Record<string, unknown>): void {
    const e = this.els.get(id);
    if (!e) return;
    e.set('s', { ...((e.get('s') as Record<string, unknown>) ?? {}), ...patch });
  }
  setZ(id: string, z: string): void {
    this.els.get(id)?.set('z', z);
  }
  /** (z, id)-sorted IDs, bottom first. */
  sortedIds(): string[] {
    const list: { id: string; z: string }[] = [];
    this.els.forEach((e, id) => list.push({ id, z: e.get('z') as string }));
    list.sort((a, b) => cmpZ(a.z, a.id, b.z, b.id));
    return list.map((l) => l.id);
  }
  /** Fractional z between two neighbours in the current order (null = open end). */
  zBetween(aboveId: string | null, belowId: string | null): string {
    const lo = belowId ? (this.els.get(belowId)?.get('z') as string | undefined) ?? null : null;
    const hi = aboveId ? (this.els.get(aboveId)?.get('z') as string | undefined) ?? null : null;
    if (lo !== null && hi !== null && lo >= hi) return generateKeyBetween(lo, null); // equal keys from a concurrent insert: go above both
    return generateKeyBetween(lo, hi);
  }
  reorder(id: string, to: 'front' | 'back' | 'forward' | 'backward'): void {
    const order = this.sortedIds();
    const i = order.indexOf(id);
    if (i < 0) return;
    const z = (k: number): string | null => (k < 0 || k >= order.length ? null : (this.els.get(order[k]!)!.get('z') as string));
    const between = (lo: string | null, hi: string | null): string => (lo !== null && hi !== null && lo >= hi ? generateKeyBetween(lo, null) : generateKeyBetween(lo, hi));
    const last = order.length - 1;
    if (to === 'front' && i < last) this.setZ(id, between(z(last), null));
    else if (to === 'back' && i > 0) this.setZ(id, between(null, z(0)));
    else if (to === 'forward' && i < last) this.setZ(id, between(z(i + 1), z(i + 2)));
    else if (to === 'backward' && i > 0) this.setZ(id, between(z(i - 2), z(i - 1)));
  }
  /** Bind (or, with null, unbind) one end of a connector. Binding writes only that end's key. */
  bindConnector(id: string, end: 'a' | 'b', target: string | null, freePoint?: [number, number]): void {
    const e = this.els.get(id);
    if (!e) return;
    this.doc.transact(() => {
      e.set(end === 'a' ? 'ba' : 'bb', target ? { id: target } : null);
      if (freePoint) e.set(end === 'a' ? 'pa' : 'pb', freePoint);
    });
  }
  reparent(id: string, frame: string | null): void {
    const e = this.els.get(id);
    if (!e) return;
    if (frame) e.set('p', frame);
    else e.delete('p');
  }
  fragment(id: string): Y.XmlFragment | undefined {
    return this.els.get(id)?.get('f') as Y.XmlFragment | undefined;
  }

  /** Canonical JSON of the whole document, for byte-for-byte replica comparison. */
  snapshot(): string {
    const out: Record<string, unknown> = {};
    for (const id of Array.from(this.els.keys()).sort()) {
      const e = this.els.get(id)!;
      const o: Record<string, unknown> = {};
      for (const k of Array.from(e.keys()).sort()) {
        const v = e.get(k);
        o[k] = v instanceof Uint8Array ? 'u8:' + Buffer.from(v).toString('hex') : v instanceof Y.XmlFragment ? 'xml:' + v.toString() : v;
      }
      out[id] = o;
    }
    return JSON.stringify(out);
  }
}

export function decodeInk(d: Uint8Array): { points: InkPoint[]; size: number; brush: string; tool: string } {
  return unpackStrokeData(d);
}
export { generateKeyBetween, generateNKeysBetween };

/** Connector end points in world space. An end bound to a live element follows it (centre of its box); a missing target falls back to the free point. */
export function resolveConnector(cd: CanvasDoc, id: string): { a: [number, number]; b: [number, number]; aBound: boolean; bBound: boolean } | null {
  const e = cd.els.get(id);
  if (!e) return null;
  const end = (bk: string, pk: string): { p: [number, number]; bound: boolean } => {
    const free = (e.get(pk) as [number, number] | undefined) ?? [0, 0];
    const t = (e.get(bk) as { id: string } | null | undefined)?.id;
    const te = t ? cd.els.get(t) : undefined;
    const w = te?.get('w') as number | undefined;
    const h = te?.get('h') as number | undefined;
    if (!te || w === undefined || h === undefined) return { p: free, bound: false };
    const m = toMatrix(te.get('x') as number[] | undefined);
    return { p: [m[0] * (w / 2) + m[2] * (h / 2) + m[4], m[1] * (w / 2) + m[3] * (h / 2) + m[5]], bound: true };
  };
  const a = end('ba', 'pa');
  const b = end('bb', 'pb');
  return { a: a.p, b: b.p, aBound: a.bound, bBound: b.bound };
}
