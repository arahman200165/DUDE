/**
 * Canvas engine prototype (PD-233 candidate), framework-free.
 *
 * Layers (bottom to top): tile canvas (ink, shapes, connectors, frames, images, and placeholders for text/cards that are too
 * small to show as DOM) -> DOM world layer (text and cards, one transform on the parent) -> overlay canvas (selection, handles).
 *
 * Data flow: Y.Doc elements map --observeDeep--> dirty IDs --> runtime records (Rt) + rbush index + tile invalidation.
 * The view (pan/zoom) never touches Yjs.
 */
import * as Y from 'yjs';
import RBush from 'rbush';
import { CanvasDoc, cmpZ, decodeInk, fragmentText, invert, mul, resolveConnector, toMatrix, type Kind } from './doc.ts';
import type { Matrix } from '../../ink/src/store.ts';
import { tessellateTs } from '../../ink/src/brush-ts.ts';

export const MIN_ZOOM = 0.1;
export const MAX_ZOOM = 8;
const TILE = 512;
const DOM_MIN_PX = 36; // text/cards are DOM only when at least this wide on screen; below it a placeholder is painted into the tile
const DOM_CAP = 260;

type M = Matrix;
interface Rt {
  id: string;
  kind: Kind;
  z: string;
  m: M;
  w: number;
  h: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  ref: Y.Map<unknown>;
  s: Record<string, unknown>;
  d: unknown;
  color: string;
  // ink
  inkSrc?: Uint8Array;
  lx0?: number; ly0?: number; lx1?: number; ly1?: number; // local bounds
  pts?: Float32Array; // x,y pairs (local) for hit testing
  size?: number;
  path?: Path2D;
  alpha?: number;
  shapePath?: Path2D;
  node?: HTMLElement;
  domVer?: number;
  ver: number;
  inTree?: boolean;
}

interface Tile {
  key: string;
  L: number;
  i: number;
  j: number;
  canvas: OffscreenCanvas;
  used: number;
}

export interface ViewState {
  tx: number; // screen CSS px of the world origin
  ty: number;
  zoom: number;
}

export interface EngineOptions {
  container: HTMLElement;
  cd: CanvasDoc;
  width: number;
  height: number;
  dpr?: number;
  /** ms of tile rasterisation allowed per frame (at least one tile is always made). */
  tileBudgetMs?: number;
  /** Called to mount a text editor over a text element's DOM node (Tiptap in the bench; injected so the core has no editor dependency). */
  mountTextEditor?: (host: HTMLElement, fragment: Y.XmlFragment) => { destroy(): void };
  /** Theme tokens read by the canvas; re-read when the theme changes (AGENTS.md: AppearanceService.revision()). */
  theme?: { fg: string; muted: string; accent: string; bg: string };
}

export interface FrameStats {
  tilesDrawn: number;
  tilesRastered: number;
  tilesMissing: number;
  elementsDrawn: number;
  domNodes: number;
  rasterMs: number;
}

const BITMAP_W = 256;
const BITMAP_H = 192;
export function makeBitmap(sha: string): OffscreenCanvas {
  let h = 0;
  for (let i = 0; i < sha.length; i++) h = (h * 31 + sha.charCodeAt(i)) >>> 0;
  const c = new OffscreenCanvas(BITMAP_W, BITMAP_H);
  const g = c.getContext('2d')!;
  const hue = h % 360;
  const grad = g.createLinearGradient(0, 0, BITMAP_W, BITMAP_H);
  grad.addColorStop(0, `hsl(${hue} 60% 55%)`);
  grad.addColorStop(1, `hsl(${(hue + 80) % 360} 65% 35%)`);
  g.fillStyle = grad;
  g.fillRect(0, 0, BITMAP_W, BITMAP_H);
  let s = h || 1;
  const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
  for (let i = 0; i < 40; i++) {
    g.fillStyle = `hsla(${(hue + rnd() * 200) % 360} 70% ${40 + rnd() * 40}% / .55)`;
    g.beginPath();
    g.arc(rnd() * BITMAP_W, rnd() * BITMAP_H, 6 + rnd() * 30, 0, Math.PI * 2);
    g.fill();
  }
  // noise speckle so a bitmap is not trivially compressible / GPU-cheap
  const id = g.getImageData(0, 0, BITMAP_W, BITMAP_H);
  for (let i = 0; i < id.data.length; i += 4) {
    const n = (rnd() - 0.5) * 24;
    id.data[i] = Math.max(0, Math.min(255, id.data[i]! + n));
    id.data[i + 1] = Math.max(0, Math.min(255, id.data[i + 1]! + n));
    id.data[i + 2] = Math.max(0, Math.min(255, id.data[i + 2]! + n));
  }
  g.putImageData(id, 0, 0);
  return c;
}

export class CanvasEngine {
  readonly cd: CanvasDoc;
  readonly view: ViewState = { tx: 0, ty: 0, zoom: 1 };
  readonly stats: FrameStats = { tilesDrawn: 0, tilesRastered: 0, tilesMissing: 0, elementsDrawn: 0, domNodes: 0, rasterMs: 0 };
  readonly selection = new Set<string>();
  theme: { fg: string; muted: string; accent: string; bg: string };

  private readonly o: EngineOptions;
  private readonly root: HTMLElement;
  private readonly cv: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly prev: OffscreenCanvas;
  private readonly prevCtx: OffscreenCanvasRenderingContext2D;
  private prevView: ViewState = { tx: 0, ty: 0, zoom: 1 };
  private readonly dom: HTMLElement;
  private readonly ov: HTMLCanvasElement;
  private readonly ovCtx: CanvasRenderingContext2D;
  private readonly tree = new RBush<Rt>(16);
  private readonly rts = new Map<string, Rt>();
  private readonly tiles = new Map<string, Tile>();
  private readonly pool: OffscreenCanvas[] = [];
  private readonly dirty = new Set<string>();
  private readonly connectorsOf = new Map<string, Set<string>>();
  private readonly bitmaps = new Map<string, OffscreenCanvas>();
  private readonly mounted = new Map<string, Rt>();
  private editor: { id: string; destroy(): void } | null = null;
  private frameNo = 0;
  private viewDirty = true;
  private overlayDirty = true;
  private pendingTiles = false;
  private W: number;
  private H: number;
  private dpr: number;
  private lastViewKey = '';
  private cancelObs: () => void;
  private tileBytes = 0;
  /** Maximum tiles kept (each 512x512x4 = 1 MiB of raster). */
  maxTiles = 180;

  constructor(o: EngineOptions) {
    this.o = o;
    this.cd = o.cd;
    this.dpr = o.dpr ?? (globalThis.devicePixelRatio || 1);
    this.W = o.width;
    this.H = o.height;
    this.theme = o.theme ?? { fg: '#e8e8ea', muted: '#8a8f98', accent: '#4aa3ff', bg: '#16181d' };
    this.root = o.container;
    Object.assign(this.root.style, { position: 'relative', overflow: 'hidden', width: `${this.W}px`, height: `${this.H}px`, touchAction: 'none', background: this.theme.bg, contain: 'strict' });
    const mk = (z: number) => {
      const c = document.createElement('canvas');
      c.width = Math.round(this.W * this.dpr);
      c.height = Math.round(this.H * this.dpr);
      Object.assign(c.style, { position: 'absolute', left: '0', top: '0', width: `${this.W}px`, height: `${this.H}px`, zIndex: String(z), pointerEvents: 'none' });
      return c;
    };
    this.cv = mk(1);
    this.ctx = this.cv.getContext('2d', { alpha: true })!;
    this.dom = document.createElement('div');
    Object.assign(this.dom.style, { position: 'absolute', left: '0', top: '0', width: '0', height: '0', transformOrigin: '0 0', zIndex: '2' });
    this.ov = mk(3);
    this.ovCtx = this.ov.getContext('2d')!;
    this.root.append(this.cv, this.dom, this.ov);
    this.prev = new OffscreenCanvas(this.cv.width, this.cv.height);
    this.prevCtx = this.prev.getContext('2d')!;
    this.loadAll();
    const obs = (events: Y.YEvent<any>[]) => {
      for (const ev of events) {
        if (ev.target === this.cd.els) for (const k of ev.keys.keys()) this.dirty.add(k);
        else if (ev.path.length >= 1) this.dirty.add(ev.path[0] as string);
      }
    };
    this.cd.els.observeDeep(obs);
    this.cancelObs = () => this.cd.els.unobserveDeep(obs);
    this.installInput();
  }

  destroy(): void {
    this.cancelObs();
    this.editor?.destroy();
    this.root.replaceChildren();
  }

  get count(): number {
    return this.rts.size;
  }
  get tileCount(): number {
    return this.tiles.size;
  }
  get tileCacheBytes(): number {
    return this.tileBytes + this.pool.length * TILE * TILE * 4;
  }
  get pending(): boolean {
    return this.pendingTiles;
  }

  // ------------------------------------------------------------------ runtime records and index

  private loadAll(): void {
    const items: Rt[] = [];
    this.cd.els.forEach((e, id) => {
      const rt = this.build(id, e, undefined);
      if (rt) {
        this.rts.set(id, rt);
        items.push(rt);
      }
    });
    const conns = items.filter((r) => r.kind === 'connector');
    for (const rt of conns) this.reindexConnector(rt);
    this.refreshConnectors(conns);
    for (const rt of items) rt.inTree = true;
    this.tree.load(items);
  }

  private build(id: string, e: Y.Map<unknown>, old: Rt | undefined): Rt | null {
    const kind = e.get('k') as Kind | undefined;
    if (!kind) return null;
    const x = e.get('x') as number[] | undefined;
    const rt: Rt = old ?? ({ id, kind, z: '', m: toMatrix(x), w: 0, h: 0, minX: 0, minY: 0, maxX: 0, maxY: 0, ref: e, s: {}, d: undefined, color: '', ver: 0 } as Rt);
    rt.ref = e;
    rt.kind = kind;
    rt.z = (e.get('z') as string) ?? '';
    rt.m = toMatrix(x);
    rt.s = (e.get('s') as Record<string, unknown>) ?? {};
    rt.d = e.get('d');
    rt.ver++;
    if (kind === 'ink') {
      const d = rt.d as Uint8Array;
      if (rt.inkSrc !== d) {
        const dec = decodeInk(d);
        const n = dec.points.length;
        const pts = new Float32Array(n * 2);
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (let i = 0; i < n; i++) {
          const p = dec.points[i]!;
          pts[i * 2] = p.x;
          pts[i * 2 + 1] = p.y;
          if (p.x < x0) x0 = p.x;
          if (p.y < y0) y0 = p.y;
          if (p.x > x1) x1 = p.x;
          if (p.y > y1) y1 = p.y;
        }
        const pad = (dec.size * 1.6) / 2;
        rt.inkSrc = d;
        rt.pts = pts;
        rt.size = dec.size;
        rt.lx0 = x0 - pad; rt.ly0 = y0 - pad; rt.lx1 = x1 + pad; rt.ly1 = y1 + pad;
        rt.path = undefined; // tessellated lazily on first draw, cached until the blob changes
        (rt as any)._dec = dec; // kept until tessellation (then dropped)
        rt.alpha = 1;
      }
      rt.color = ((e.get('c') as string) ?? 'auto');
      this.setBoundsFromLocal(rt, rt.lx0!, rt.ly0!, rt.lx1!, rt.ly1!);
    } else if (kind === 'connector') {
      rt.color = '';
      // bounds are refreshed from the endpoints in refreshConnectors
    } else {
      rt.w = (e.get('w') as number) ?? 0;
      rt.h = (e.get('h') as number) ?? 0;
      rt.shapePath = undefined;
      this.setBoundsFromLocal(rt, 0, 0, rt.w, rt.h);
    }
    return rt;
  }

  private setBoundsFromLocal(rt: Rt, x0: number, y0: number, x1: number, y1: number): void {
    const m = rt.m;
    const xs = [m[0] * x0 + m[2] * y0 + m[4], m[0] * x1 + m[2] * y0 + m[4], m[0] * x0 + m[2] * y1 + m[4], m[0] * x1 + m[2] * y1 + m[4]];
    const ys = [m[1] * x0 + m[3] * y0 + m[5], m[1] * x1 + m[3] * y0 + m[5], m[1] * x0 + m[3] * y1 + m[5], m[1] * x1 + m[3] * y1 + m[5]];
    rt.minX = Math.min(...xs); rt.maxX = Math.max(...xs); rt.minY = Math.min(...ys); rt.maxY = Math.max(...ys);
  }

  private reindexConnector(rt: Rt): void {
    for (const k of ['ba', 'bb']) {
      const t = (rt.ref.get(k) as { id: string } | null | undefined)?.id;
      if (t) {
        let s = this.connectorsOf.get(t);
        if (!s) this.connectorsOf.set(t, (s = new Set()));
        s.add(rt.id);
      }
    }
  }
  private refreshConnectors(list: Rt[]): void {
    for (const rt of list) {
      const c = resolveConnector(this.cd, rt.id);
      if (!c) continue;
      const pad = 8;
      rt.minX = Math.min(c.a[0], c.b[0]) - pad; rt.maxX = Math.max(c.a[0], c.b[0]) + pad;
      rt.minY = Math.min(c.a[1], c.b[1]) - pad; rt.maxY = Math.max(c.a[1], c.b[1]) + pad;
      (rt as any)._c = c;
    }
  }

  private treeOut(rt: Rt): void {
    if (rt.inTree) { this.tree.remove(rt); rt.inTree = false; }
  }
  private treeIn(rt: Rt): void {
    if (!rt.inTree) { this.tree.insert(rt); rt.inTree = true; }
  }

  private applyDirty(): boolean {
    if (this.dirty.size === 0) return false;
    const ids = Array.from(this.dirty);
    this.dirty.clear();
    const conns = new Set<string>();
    for (const id of ids) {
      const old = this.rts.get(id);
      const e = this.cd.els.get(id);
      if (old) {
        this.treeOut(old);
        this.invalidate(old.minX, old.minY, old.maxX, old.maxY);
        if (old.node && !e) {
          old.node.remove();
          this.mounted.delete(id);
        }
      }
      const cs = this.connectorsOf.get(id);
      if (cs) for (const c of cs) conns.add(c); // a moved target drags its connectors; a deleted one sends them back to their free point
      if (!e) {
        this.rts.delete(id);
        this.selection.delete(id);
        continue;
      }
      const rt = this.build(id, e, old);
      if (!rt) continue;
      this.rts.set(id, rt);
      if (rt.kind === 'connector') {
        this.reindexConnector(rt);
        conns.add(id);
      } else {
        this.treeIn(rt);
        this.invalidate(rt.minX, rt.minY, rt.maxX, rt.maxY);
      }
      if (rt.node) rt.domVer = -1;
    }
    for (const cid of conns) {
      const rt = this.rts.get(cid);
      if (!rt || rt.kind !== 'connector') continue;
      if (rt.inTree) this.invalidate(rt.minX, rt.minY, rt.maxX, rt.maxY);
      this.treeOut(rt);
      this.refreshConnectors([rt]);
      this.treeIn(rt);
      this.invalidate(rt.minX, rt.minY, rt.maxX, rt.maxY);
    }
    this.overlayDirty = true;
    return true;
  }

  private invalidate(x0: number, y0: number, x1: number, y1: number): void {
    for (const [key, t] of this.tiles) {
      const s = Math.pow(2, t.L / 4);
      const tw = TILE / s;
      const tx0 = t.i * tw, ty0 = t.j * tw;
      if (x1 >= tx0 && x0 <= tx0 + tw && y1 >= ty0 && y0 <= ty0 + tw) {
        this.releaseTile(t);
        this.tiles.delete(key);
      }
    }
  }
  private releaseTile(t: Tile): void {
    this.tileBytes -= TILE * TILE * 4;
    this.pool.push(t.canvas);
  }

  // ------------------------------------------------------------------ tessellation cache

  private ensurePath(rt: Rt): Path2D {
    if (rt.path) return rt.path;
    const dec = (rt as any)._dec ?? decodeInk(rt.inkSrc!);
    const tess = tessellateTs({ brush: dec.brush, size: dec.size, points: dec.points });
    const p = new Path2D();
    for (const poly of tess.outlines) {
      if (poly.length < 2) continue;
      p.moveTo(poly[0]![0], poly[0]![1]);
      for (let i = 1; i < poly.length; i++) p.lineTo(poly[i]![0], poly[i]![1]);
      p.closePath();
    }
    rt.path = p;
    (rt as any)._dec = undefined;
    return p;
  }

  private shapePath(rt: Rt): Path2D {
    if (rt.shapePath) return rt.shapePath;
    const w = rt.w, h = rt.h;
    const p = new Path2D();
    switch ((rt.d as { shape?: string } | undefined)?.shape) {
      case 'ellipse': p.ellipse(w / 2, h / 2, w / 2, h / 2, 0, 0, Math.PI * 2); break;
      case 'diamond': p.moveTo(w / 2, 0); p.lineTo(w, h / 2); p.lineTo(w / 2, h); p.lineTo(0, h / 2); p.closePath(); break;
      case 'triangle': p.moveTo(w / 2, 0); p.lineTo(w, h); p.lineTo(0, h); p.closePath(); break;
      case 'line': p.moveTo(0, 0); p.lineTo(w, h); break;
      default: p.rect(0, 0, w, h);
    }
    rt.shapePath = p;
    return p;
  }

  private bitmap(sha: string): OffscreenCanvas {
    let b = this.bitmaps.get(sha);
    if (!b) this.bitmaps.set(sha, (b = makeBitmap(sha)));
    return b;
  }

  // ------------------------------------------------------------------ tiles

  private levelFor(zoom: number): number {
    return Math.round(4 * Math.log2(zoom * this.dpr));
  }

  private rasterTile(t: Tile): number {
    const ctx = t.canvas.getContext('2d')!;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, TILE, TILE);
    const s = Math.pow(2, t.L / 4);
    const tw = TILE / s;
    const x0 = t.i * tw, y0 = t.j * tw;
    const items = this.tree.search({ minX: x0, minY: y0, maxX: x0 + tw, maxY: y0 + tw });
    items.sort((a, b) => cmpZ(a.z, a.id, b.z, b.id));
    const base: M = [s, 0, 0, s, -x0 * s, -y0 * s];
    const px = (this.dpr) / s; // CSS px per tile px... screen size of a world unit at this level = s / dpr
    const cssPerUnit = s / this.dpr;
    let drawn = 0;
    for (const rt of items) {
      const sw = (rt.maxX - rt.minX) * cssPerUnit;
      const sh = (rt.maxY - rt.minY) * cssPerUnit;
      const tiny = sw < 2 && sh < 2;
      if (rt.kind === 'text' || rt.kind === 'card') {
        if (sw >= DOM_MIN_PX) continue; // DOM layer draws it
        ctx.setTransform(base[0], 0, 0, base[3], base[4], base[5]);
        ctx.fillStyle = rt.kind === 'card' ? this.theme.accent : this.theme.muted;
        ctx.globalAlpha = rt.kind === 'card' ? 0.55 : 0.35;
        ctx.fillRect(rt.minX, rt.minY, Math.max(rt.maxX - rt.minX, 1 / s), Math.max(rt.maxY - rt.minY, 1 / s));
        ctx.globalAlpha = 1;
        drawn++;
        continue;
      }
      if (tiny) {
        // sub-2px: one filled rect of the colour, no tessellation (LOD)
        ctx.setTransform(base[0], 0, 0, base[3], base[4], base[5]);
        ctx.fillStyle = rt.kind === 'ink' ? (rt.color === 'auto' || !rt.color ? this.theme.fg : rt.color) : this.theme.muted;
        ctx.fillRect(rt.minX, rt.minY, Math.max(rt.maxX - rt.minX, 1.2 / s), Math.max(rt.maxY - rt.minY, 1.2 / s));
        drawn++;
        continue;
      }
      const m = mul(rt.m, base);
      ctx.setTransform(m[0], m[1], m[2], m[3], m[4], m[5]);
      switch (rt.kind) {
        case 'ink': {
          const path = this.ensurePath(rt);
          ctx.globalAlpha = rt.alpha ?? 1;
          ctx.fillStyle = rt.color === 'auto' || !rt.color ? this.theme.fg : rt.color;
          ctx.fill(path, 'nonzero');
          ctx.globalAlpha = 1;
          break;
        }
        case 'shape': {
          const p = this.shapePath(rt);
          const st = rt.s as { stroke?: string; fill?: string | null; sw?: number };
          if (st.fill) { ctx.fillStyle = st.fill; ctx.fill(p); }
          ctx.strokeStyle = st.stroke ?? this.theme.fg;
          ctx.lineWidth = st.sw ?? 2;
          ctx.stroke(p);
          break;
        }
        case 'frame': {
          ctx.strokeStyle = this.theme.muted;
          ctx.lineWidth = 1.5 / (s / 1);
          ctx.setLineDash([8 / s, 6 / s]);
          ctx.strokeRect(0, 0, rt.w, rt.h);
          ctx.setLineDash([]);
          ctx.fillStyle = this.theme.muted;
          ctx.font = `${14 / s * s}px sans-serif`;
          ctx.fillText(String((rt.s as { title?: string }).title ?? ''), 0, -6);
          break;
        }
        case 'image': {
          ctx.drawImage(this.bitmap((rt.d as { sha: string }).sha), 0, 0, rt.w, rt.h);
          break;
        }
        case 'connector': {
          const c = (rt as any)._c as { a: [number, number]; b: [number, number] } | undefined;
          if (!c) break;
          ctx.setTransform(base[0], 0, 0, base[3], base[4], base[5]);
          ctx.strokeStyle = this.theme.fg;
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(c.a[0], c.a[1]);
          ctx.lineTo(c.b[0], c.b[1]);
          const ang = Math.atan2(c.b[1] - c.a[1], c.b[0] - c.a[0]);
          ctx.lineTo(c.b[0] - 10 * Math.cos(ang - 0.4), c.b[1] - 10 * Math.sin(ang - 0.4));
          ctx.moveTo(c.b[0], c.b[1]);
          ctx.lineTo(c.b[0] - 10 * Math.cos(ang + 0.4), c.b[1] - 10 * Math.sin(ang + 0.4));
          ctx.stroke();
          break;
        }
      }
      drawn++;
    }
    void px;
    this.stats.elementsDrawn += drawn;
    return items.length;
  }

  private getTile(L: number, i: number, j: number): Tile | undefined {
    const t = this.tiles.get(`${L}:${i}:${j}`);
    if (t) t.used = this.frameNo;
    return t;
  }
  private makeTile(L: number, i: number, j: number): Tile {
    if (this.tiles.size >= this.maxTiles) this.evict();
    const canvas = this.pool.pop() ?? new OffscreenCanvas(TILE, TILE);
    this.tileBytes += TILE * TILE * 4;
    const t: Tile = { key: `${L}:${i}:${j}`, L, i, j, canvas, used: this.frameNo };
    this.tiles.set(t.key, t);
    return t;
  }
  private evict(): void {
    // least recently used, never one used this frame
    let n = Math.max(8, this.tiles.size - this.maxTiles + 8);
    const arr = Array.from(this.tiles.values()).filter((t) => t.used < this.frameNo).sort((a, b) => a.used - b.used);
    for (const t of arr) {
      if (n-- <= 0) break;
      this.tiles.delete(t.key);
      this.releaseTile(t);
    }
  }
  clearTileCache(): void {
    for (const t of this.tiles.values()) this.releaseTile(t);
    this.tiles.clear();
    this.viewDirty = true;
  }

  // ------------------------------------------------------------------ frame

  /** Render one frame if anything changed. Returns true when it drew. */
  renderFrame(): boolean {
    this.frameNo++;
    const changed = this.applyDirty();
    const v = this.view;
    const vk = `${v.tx}|${v.ty}|${v.zoom}`;
    if (vk !== this.lastViewKey) {
      this.lastViewKey = vk;
      this.viewDirty = true;
    }
    if (!this.viewDirty && !changed && !this.pendingTiles && !this.overlayDirty) return false;
    const st = this.stats;
    st.tilesDrawn = 0; st.tilesRastered = 0; st.tilesMissing = 0; st.elementsDrawn = 0; st.rasterMs = 0;
    const dpr = this.dpr;
    const z = v.zoom;
    const L = this.levelFor(z);
    const s = Math.pow(2, L / 4);
    const tw = TILE / s;
    const wx0 = -v.tx / z, wy0 = -v.ty / z, wx1 = (this.W - v.tx) / z, wy1 = (this.H - v.ty) / z;
    const i0 = Math.floor(wx0 / tw), i1 = Math.floor(wx1 / tw), j0 = Math.floor(wy0 / tw), j1 = Math.floor(wy1 / tw);
    const ctx = this.ctx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    // pass 1: which needed tiles exist
    const needed: { i: number; j: number; tile?: Tile }[] = [];
    let missing = 0;
    for (let j = j0; j <= j1; j++)
      for (let i = i0; i <= i1; i++) {
        const tile = this.getTile(L, i, j);
        if (!tile) missing++;
        needed.push({ i, j, tile });
      }
    st.tilesMissing = missing;
    const dest = (i: number, j: number) => {
      const x0 = Math.round((i * tw * z + v.tx) * dpr), y0 = Math.round((j * tw * z + v.ty) * dpr);
      const x1 = Math.round(((i + 1) * tw * z + v.tx) * dpr), y1 = Math.round(((j + 1) * tw * z + v.ty) * dpr);
      return [x0, y0, x1 - x0, y1 - y0] as const;
    };
    if (missing > 0) {
      // backdrop: the previous frame, scaled and shifted, so un-rastered tiles show a blurry stand-in instead of a hole
      ctx.clearRect(0, 0, this.cv.width, this.cv.height);
      const pv = this.prevView;
      const k = z / pv.zoom;
      ctx.drawImage(this.prev, (v.tx - pv.tx * k) * dpr, (v.ty - pv.ty * k) * dpr, this.prev.width * k, this.prev.height * k);
      for (const n of needed) if (n.tile) { const [x, y, w, h] = dest(n.i, n.j); ctx.clearRect(x, y, w, h); }
    } else {
      ctx.clearRect(0, 0, this.cv.width, this.cv.height);
    }
    for (const n of needed) if (n.tile) { const [x, y, w, h] = dest(n.i, n.j); ctx.drawImage(n.tile.canvas, 0, 0, TILE, TILE, x, y, w, h); st.tilesDrawn++; }
    // pass 2: rasterise missing tiles nearest the centre first, within the budget
    if (missing > 0) {
      const ci = (i0 + i1) / 2, cj = (j0 + j1) / 2;
      const todo = needed.filter((n) => !n.tile).sort((a, b) => Math.hypot(a.i - ci, a.j - cj) - Math.hypot(b.i - ci, b.j - cj));
      const budget = this.o.tileBudgetMs ?? 8;
      const t0 = performance.now();
      let made = 0;
      for (const n of todo) {
        if (made > 0 && performance.now() - t0 > budget) break;
        const tile = this.makeTile(L, n.i, n.j);
        this.rasterTile(tile);
        const [x, y, w, h] = dest(n.i, n.j);
        ctx.clearRect(x, y, w, h);
        ctx.drawImage(tile.canvas, 0, 0, TILE, TILE, x, y, w, h);
        made++;
        st.tilesDrawn++;
      }
      st.tilesRastered = made;
      st.tilesMissing = missing - made;
      st.rasterMs = performance.now() - t0;
      this.pendingTiles = missing - made > 0;
    } else {
      this.pendingTiles = false;
    }
    if (this.viewDirty || changed || missing > 0) {
      this.prevCtx.setTransform(1, 0, 0, 1, 0, 0);
      this.prevCtx.clearRect(0, 0, this.prev.width, this.prev.height);
      this.prevCtx.drawImage(this.cv, 0, 0);
      this.prevView = { tx: v.tx, ty: v.ty, zoom: v.zoom };
    }
    this.syncDom(wx0, wy0, wx1, wy1);
    if (this.viewDirty || this.overlayDirty) this.drawOverlay();
    this.viewDirty = false;
    this.overlayDirty = false;
    return true;
  }

  // ------------------------------------------------------------------ DOM layer (text and cards)

  private syncDom(wx0: number, wy0: number, wx1: number, wy1: number): void {
    const v = this.view;
    this.dom.style.transform = `translate(${v.tx}px,${v.ty}px) scale(${v.zoom})`;
    const cand = this.tree.search({ minX: wx0 - 50, minY: wy0 - 50, maxX: wx1 + 50, maxY: wy1 + 50 });
    const want: Rt[] = [];
    for (const rt of cand) if ((rt.kind === 'text' || rt.kind === 'card') && (rt.maxX - rt.minX) * v.zoom >= DOM_MIN_PX) want.push(rt);
    if (want.length > DOM_CAP) {
      const cx = (wx0 + wx1) / 2, cy = (wy0 + wy1) / 2;
      want.sort((a, b) => Math.hypot((a.minX + a.maxX) / 2 - cx, (a.minY + a.maxY) / 2 - cy) - Math.hypot((b.minX + b.maxX) / 2 - cx, (b.minY + b.maxY) / 2 - cy));
      want.length = DOM_CAP;
    }
    const keep = new Set(want.map((r) => r.id));
    for (const [id, rt] of this.mounted) {
      if (!keep.has(id) && this.editor?.id !== id) {
        rt.node?.remove();
        rt.node = undefined;
        this.mounted.delete(id);
      }
    }
    for (const rt of want) {
      if (!rt.node) {
        rt.node = document.createElement('div');
        rt.node.dataset.id = rt.id;
        this.dom.appendChild(rt.node);
        this.mounted.set(rt.id, rt);
        rt.domVer = -1;
      }
      if (rt.domVer !== rt.ver) {
        rt.domVer = rt.ver;
        this.fillNode(rt);
      }
    }
    this.stats.domNodes = this.mounted.size;
  }

  private fillNode(rt: Rt): void {
    const n = rt.node!;
    const m = rt.m;
    n.style.cssText = `position:absolute;left:0;top:0;width:${rt.w}px;height:${rt.h}px;transform:matrix(${m[0]},${m[1]},${m[2]},${m[3]},${m[4]},${m[5]});transform-origin:0 0;overflow:hidden;contain:layout paint style;box-sizing:border-box;color:${this.theme.fg};font:14px/1.35 system-ui,sans-serif;` + (rt.kind === 'card' ? `background:${this.theme.bg};border:1px solid ${this.theme.accent};border-radius:8px;padding:8px;` : 'padding:2px 4px;');
    if (this.editor?.id === rt.id) return;
    if (rt.kind === 'card') {
      const d = rt.d as { title: string; tags?: string[]; snippet?: string };
      n.innerHTML = '';
      const t = document.createElement('div');
      t.textContent = d.title;
      t.style.cssText = 'font-weight:600;margin-bottom:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
      const tags = document.createElement('div');
      tags.textContent = (d.tags ?? []).map((x) => '#' + x).join(' ');
      tags.style.cssText = `color:${this.theme.accent};font-size:11px;margin-bottom:4px`;
      const sn = document.createElement('div');
      sn.textContent = d.snippet ?? '';
      sn.style.cssText = `color:${this.theme.muted};font-size:12px;max-height:3.9em;overflow:hidden`;
      n.append(t, tags, sn);
    } else {
      const f = rt.ref.get('f') as Y.XmlFragment | undefined;
      n.textContent = f ? fragmentText(f) : '';
    }
  }

  // ------------------------------------------------------------------ selection, hit testing, handles

  screenToWorld(sx: number, sy: number): [number, number] {
    return [(sx - this.view.tx) / this.view.zoom, (sy - this.view.ty) / this.view.zoom];
  }

  /** Top-most element under a world point, with tolerance in screen px. */
  hitTest(wx: number, wy: number, tolPx = 6): string | null {
    const tol = tolPx / this.view.zoom;
    const cand = this.tree.search({ minX: wx - tol, minY: wy - tol, maxX: wx + tol, maxY: wy + tol });
    cand.sort((a, b) => cmpZ(b.z, b.id, a.z, a.id)); // top first
    for (const rt of cand) {
      if (rt.kind === 'ink') {
        if (this.hitInk(rt, wx, wy, tol)) return rt.id;
      } else if (rt.kind === 'connector') {
        const c = (rt as any)._c as { a: [number, number]; b: [number, number] } | undefined;
        if (c && distSeg(wx, wy, c.a[0], c.a[1], c.b[0], c.b[1]) <= tol) return rt.id;
      } else if (rt.kind === 'frame') {
        const inv = invert(rt.m);
        const lx = inv[0] * wx + inv[2] * wy + inv[4], ly = inv[1] * wx + inv[3] * wy + inv[5];
        const nearEdge = Math.min(Math.abs(lx), Math.abs(lx - rt.w), Math.abs(ly), Math.abs(ly - rt.h)) <= tol;
        if (nearEdge && lx >= -tol && ly >= -tol && lx <= rt.w + tol && ly <= rt.h + tol) return rt.id;
      } else {
        const inv = invert(rt.m);
        const lx = inv[0] * wx + inv[2] * wy + inv[4], ly = inv[1] * wx + inv[3] * wy + inv[5];
        if (rt.kind === 'shape' && (rt.d as { shape?: string }).shape === 'ellipse') {
          const nx = (lx - rt.w / 2) / (rt.w / 2 + tol), ny = (ly - rt.h / 2) / (rt.h / 2 + tol);
          if (nx * nx + ny * ny <= 1) return rt.id;
        } else if (lx >= -tol && ly >= -tol && lx <= rt.w + tol && ly <= rt.h + tol) return rt.id;
      }
    }
    return null;
  }

  private hitInk(rt: Rt, wx: number, wy: number, tol: number): boolean {
    const inv = invert(rt.m);
    const lx = inv[0] * wx + inv[2] * wy + inv[4], ly = inv[1] * wx + inv[3] * wy + inv[5];
    const r = tol + (rt.size ?? 2) / 2;
    const p = rt.pts!;
    const n = p.length / 2;
    if (n === 1) return Math.hypot(lx - p[0]!, ly - p[1]!) <= r;
    for (let i = 0; i < n - 1; i++) if (distSeg(lx, ly, p[i * 2]!, p[i * 2 + 1]!, p[i * 2 + 2]!, p[i * 2 + 3]!) <= r) return true;
    return false;
  }

  /** Elements whose bounds intersect a world rectangle (marquee). */
  marquee(x0: number, y0: number, x1: number, y1: number): string[] {
    return this.tree.search({ minX: Math.min(x0, x1), minY: Math.min(y0, y1), maxX: Math.max(x0, x1), maxY: Math.max(y0, y1) }).map((r) => r.id);
  }

  select(ids: string[]): void {
    this.selection.clear();
    for (const id of ids) this.selection.add(id);
    this.overlayDirty = true;
  }

  selectionBounds(): { x0: number; y0: number; x1: number; y1: number } | null {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const id of this.selection) {
      const r = this.rts.get(id);
      if (!r) continue;
      x0 = Math.min(x0, r.minX); y0 = Math.min(y0, r.minY); x1 = Math.max(x1, r.maxX); y1 = Math.max(y1, r.maxY);
    }
    return x0 === Infinity ? null : { x0, y0, x1, y1 };
  }

  /** Eight resize handles plus a rotate handle, in world coordinates. */
  handles(): { name: string; x: number; y: number }[] {
    const b = this.selectionBounds();
    if (!b) return [];
    const mx = (b.x0 + b.x1) / 2, my = (b.y0 + b.y1) / 2;
    const hs = [['nw', b.x0, b.y0], ['n', mx, b.y0], ['ne', b.x1, b.y0], ['e', b.x1, my], ['se', b.x1, b.y1], ['s', mx, b.y1], ['sw', b.x0, b.y1], ['w', b.x0, my]] as const;
    return [...hs.map(([name, x, y]) => ({ name, x, y })), { name: 'rotate', x: mx, y: b.y0 - 24 / this.view.zoom }];
  }
  hitHandle(wx: number, wy: number, tolPx = 9): string | null {
    const tol = tolPx / this.view.zoom;
    for (const h of this.handles()) if (Math.abs(h.x - wx) <= tol && Math.abs(h.y - wy) <= tol) return h.name;
    return null;
  }

  /** Resize the selection by dragging a handle: scale about the opposite corner, written as a transform on each element. */
  resizeSelection(handle: string, wx: number, wy: number): void {
    const b = this.selectionBounds();
    if (!b) return;
    const w = b.x1 - b.x0, h = b.y1 - b.y0;
    let ox = b.x0, oy = b.y0, sx = 1, sy = 1;
    if (handle.includes('e')) { ox = b.x0; sx = (wx - b.x0) / w; }
    if (handle.includes('w')) { ox = b.x1; sx = (b.x1 - wx) / w; }
    if (handle.includes('s')) { oy = b.y0; sy = (wy - b.y0) / h; }
    if (handle.includes('n')) { oy = b.y1; sy = (b.y1 - wy) / h; }
    if (!isFinite(sx) || !isFinite(sy) || Math.abs(sx) < 0.01 || Math.abs(sy) < 0.01) return;
    this.cd.transform(Array.from(this.selection), [sx, 0, 0, sy, ox - ox * sx, oy - oy * sy]);
  }

  private drawOverlay(): void {
    const g = this.ovCtx;
    const v = this.view;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, this.ov.width, this.ov.height);
    if (this.selection.size === 0) return;
    g.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    g.lineWidth = 1.5;
    g.strokeStyle = this.theme.accent;
    g.fillStyle = this.theme.bg;
    let drawn = 0;
    for (const id of this.selection) {
      const r = this.rts.get(id);
      if (!r || drawn++ > 400) continue;
      g.strokeRect(r.minX * v.zoom + v.tx, r.minY * v.zoom + v.ty, (r.maxX - r.minX) * v.zoom, (r.maxY - r.minY) * v.zoom);
    }
    const b = this.selectionBounds();
    if (!b) return;
    g.setLineDash([5, 4]);
    g.strokeRect(b.x0 * v.zoom + v.tx, b.y0 * v.zoom + v.ty, (b.x1 - b.x0) * v.zoom, (b.y1 - b.y0) * v.zoom);
    g.setLineDash([]);
    for (const h of this.handles()) {
      const px = h.x * v.zoom + v.tx, py = h.y * v.zoom + v.ty;
      g.beginPath();
      if (h.name === 'rotate') g.arc(px, py, 5, 0, Math.PI * 2);
      else g.rect(px - 4, py - 4, 8, 8);
      g.fill();
      g.stroke();
    }
  }

  // ------------------------------------------------------------------ view

  setView(tx: number, ty: number, zoom: number): void {
    this.view.tx = tx;
    this.view.ty = ty;
    this.view.zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
  }
  panBy(dx: number, dy: number): void {
    this.view.tx += dx;
    this.view.ty += dy;
  }
  zoomAt(cx: number, cy: number, factor: number): void {
    const v = this.view;
    const nz = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, v.zoom * factor));
    const k = nz / v.zoom;
    v.tx = cx - (cx - v.tx) * k;
    v.ty = cy - (cy - v.ty) * k;
    v.zoom = nz;
  }
  /** Fit all content (or a rect) in the viewport. */
  fit(): void {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const r of this.rts.values()) { x0 = Math.min(x0, r.minX); y0 = Math.min(y0, r.minY); x1 = Math.max(x1, r.maxX); y1 = Math.max(y1, r.maxY); }
    const z = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.min(this.W / (x1 - x0), this.H / (y1 - y0))));
    this.setView(-x0 * z + (this.W - (x1 - x0) * z) / 2, -y0 * z + (this.H - (y1 - y0) * z) / 2, z);
  }

  // ------------------------------------------------------------------ input

  private pointers = new Map<number, { x: number; y: number }>();
  private pinch: { d: number; cx: number; cy: number } | null = null;
  private drag: null | { kind: 'pan' | 'move' | 'marquee' | 'handle'; lx: number; ly: number; sx: number; sy: number; handle?: string } = null;
  /** Marquee rectangle (screen px) drawn by the overlay while dragging. */
  marqueeRect: { x0: number; y0: number; x1: number; y1: number } | null = null;

  private installInput(): void {
    const el = this.root;
    el.addEventListener('wheel', (e) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      if (e.ctrlKey) this.zoomAt(e.clientX - r.left, e.clientY - r.top, Math.exp(-e.deltaY * 0.012)); // trackpad pinch arrives as ctrl+wheel
      else this.panBy(-e.deltaX, -e.deltaY);
    }, { passive: false });
    el.addEventListener('pointerdown', (e) => {
      const r = el.getBoundingClientRect();
      const x = e.clientX - r.left, y = e.clientY - r.top;
      this.pointers.set(e.pointerId, { x, y });
      if (this.pointers.size === 2) {
        const [a, b] = Array.from(this.pointers.values());
        this.pinch = { d: Math.hypot(a!.x - b!.x, a!.y - b!.y), cx: (a!.x + b!.x) / 2, cy: (a!.y + b!.y) / 2 };
        this.drag = null;
        return;
      }
      const [wx, wy] = this.screenToWorld(x, y);
      if (e.button === 1 || e.shiftKey && false) { this.drag = { kind: 'pan', lx: x, ly: y, sx: x, sy: y }; return; }
      const hh = this.selection.size ? this.hitHandle(wx, wy) : null;
      if (hh) { this.drag = { kind: 'handle', lx: wx, ly: wy, sx: x, sy: y, handle: hh }; return; }
      const hit = this.hitTest(wx, wy);
      if (hit) {
        if (!this.selection.has(hit)) this.select([hit]);
        this.drag = { kind: 'move', lx: wx, ly: wy, sx: x, sy: y };
      } else if (e.pointerType === 'touch' || e.pointerType === 'mouse' && e.altKey) {
        this.drag = { kind: 'pan', lx: x, ly: y, sx: x, sy: y };
      } else {
        this.select([]);
        this.drag = { kind: 'marquee', lx: x, ly: y, sx: x, sy: y };
      }
    });
    el.addEventListener('pointermove', (e) => {
      const p = this.pointers.get(e.pointerId);
      const r = el.getBoundingClientRect();
      const x = e.clientX - r.left, y = e.clientY - r.top;
      if (p) { p.x = x; p.y = y; }
      if (this.pinch && this.pointers.size >= 2) {
        const [a, b] = Array.from(this.pointers.values());
        const d = Math.hypot(a!.x - b!.x, a!.y - b!.y);
        const cx = (a!.x + b!.x) / 2, cy = (a!.y + b!.y) / 2;
        this.panBy(cx - this.pinch.cx, cy - this.pinch.cy);
        if (this.pinch.d > 0) this.zoomAt(cx, cy, d / this.pinch.d);
        this.pinch = { d, cx, cy };
        return;
      }
      const dr = this.drag;
      if (!dr) return;
      if (dr.kind === 'pan') { this.panBy(x - dr.lx, y - dr.ly); dr.lx = x; dr.ly = y; }
      else if (dr.kind === 'move') {
        const [wx, wy] = this.screenToWorld(x, y);
        this.cd.move(Array.from(this.selection), wx - dr.lx, wy - dr.ly);
        dr.lx = wx; dr.ly = wy;
      } else if (dr.kind === 'handle') {
        const [wx, wy] = this.screenToWorld(x, y);
        this.resizeSelection(dr.handle!, wx, wy);
      } else if (dr.kind === 'marquee') {
        this.marqueeRect = { x0: dr.sx, y0: dr.sy, x1: x, y1: y };
        const [a, b] = this.screenToWorld(dr.sx, dr.sy);
        const [c, d] = this.screenToWorld(x, y);
        this.select(this.marquee(a, b, c, d));
      }
    });
    const up = (e: PointerEvent) => {
      this.pointers.delete(e.pointerId);
      if (this.pointers.size < 2) this.pinch = null;
      if (this.pointers.size === 0) { this.drag = null; this.marqueeRect = null; }
    };
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    el.addEventListener('dblclick', (e) => {
      const r = el.getBoundingClientRect();
      const [wx, wy] = this.screenToWorld(e.clientX - r.left, e.clientY - r.top);
      const id = this.hitTest(wx, wy);
      if (id && this.rts.get(id)?.kind === 'text') this.editText(id);
    });
  }

  /** Mount a text editor on a text element (mountTextEditor is injected). */
  editText(id: string): void {
    const rt = this.rts.get(id);
    const frag = rt?.ref.get('f') as Y.XmlFragment | undefined;
    if (!rt || !frag || !this.o.mountTextEditor) return;
    this.editor?.destroy();
    this.syncDom(...this.worldRect());
    if (!rt.node) return;
    rt.node.textContent = '';
    const host = document.createElement('div');
    rt.node.appendChild(host);
    const ed = this.o.mountTextEditor(host, frag);
    this.editor = { id, destroy: () => { ed.destroy(); this.editor = null; if (rt.node) rt.domVer = -1; } };
  }
  stopEditing(): void {
    this.editor?.destroy();
  }
  private worldRect(): [number, number, number, number] {
    const v = this.view;
    return [-v.tx / v.zoom, -v.ty / v.zoom, (this.W - v.tx) / v.zoom, (this.H - v.ty) / v.zoom];
  }

  /** Visible element count at the current view (rbush query), for the benchmark report. */
  visibleCount(): number {
    const [a, b, c, d] = this.worldRect();
    return this.tree.search({ minX: a, minY: b, maxX: c, maxY: d }).length;
  }
  get indexSize(): number {
    return this.tree.all().length;
  }
}

function distSeg(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax, dy = by - ay;
  const l2 = dx * dx + dy * dy;
  let t = l2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / l2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
