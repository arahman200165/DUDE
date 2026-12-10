/** Benchmark scene generator: 5,000 mixed elements, ~60% ink (real fixture strokes), 15% shapes, 10% text, 10% cards, 5% images. */
import { CanvasDoc, generateNKeysBetween, type ElementSpec } from './doc.ts';
import { packStrokeData } from '../../ink/src/store.ts';
import type { Stroke } from '../../ink/src/types.ts';

export const SCENE = { width: 8000, height: 5000 };
export const IMAGE_VARIANTS = 24;

export function mulberry(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const WORDS = 'ink canvas layer zoom stroke merge replica frame card shape plan idea todo review sketch note draft link graph arrow cluster pen tile cache index sync offline'.split(' ');

export interface SceneOptions {
  total?: number;
  seed?: number;
  /** Pool of real fixture strokes (the ink spike's big-note20). */
  strokes: Stroke[];
}

export function buildScene(opt: SceneOptions): { specs: ElementSpec[]; counts: Record<string, number> } {
  const total = opt.total ?? 5000;
  const r = mulberry(opt.seed ?? 966);
  const nInk = Math.round(total * 0.6);
  const nShape = Math.round(total * 0.15);
  const nText = Math.round(total * 0.1);
  const nCard = Math.round(total * 0.1);
  const nImg = total - nInk - nShape - nText - nCard;
  const specs: ElementSpec[] = [];
  const W = SCENE.width, H = SCENE.height;
  // ---- ink: clusters of ~75 contiguous fixture strokes (a couple of handwritten lines), shifted to a random place
  const per = 75;
  let made = 0;
  let idc = 0;
  while (made < nInk) {
    const start = Math.floor(r() * (opt.strokes.length - per));
    const run = opt.strokes.slice(start, start + per);
    let minX = Infinity, minY = Infinity;
    for (const s of run) for (const p of s.points) { minX = Math.min(minX, p.x); minY = Math.min(minY, p.y); }
    const ox = r() * (W - 850) - minX;
    const oy = r() * (H - 150) - minY;
    for (const s of run) {
      if (made >= nInk) break;
      const points = s.points.map((p) => ({ ...p, x: p.x + ox, y: p.y + oy }));
      const colored = r() < 0.1;
      const moved = r() < 0.1;
      specs.push({
        id: `i${idc++}`.padStart(7, '0'),
        kind: 'ink',
        z: '',
        d: packStrokeData({ tool: s.tool, brush: s.brush, size: s.size, startTime: s.startTime, points }),
        c: colored ? '#ff6b6b' : undefined,
        x: moved ? [Math.round(r() * 60 - 30), Math.round(r() * 60 - 30)] : undefined,
      });
      made++;
    }
  }
  const shapes = ['rect', 'ellipse', 'diamond', 'triangle', 'line'];
  const palette = ['#9ecbff', '#ffd479', '#a5e887', '#ff9bd2', '#c9b6ff', '#ffffff'];
  const rnd = (a: number, b: number) => Math.round(a + r() * (b - a));
  const nConn = 80, nFrame = 20;
  const shapeIds: string[] = [];
  for (let i = 0; i < nShape - nConn - nFrame; i++) {
    const id = `s${i}`.padStart(7, '0');
    shapeIds.push(id);
    const fill = r() < 0.5;
    specs.push({ id, kind: 'shape', z: '', x: [rnd(0, W - 240), rnd(0, H - 240)], w: rnd(40, 220), h: rnd(30, 180), d: { shape: shapes[Math.floor(r() * shapes.length)] }, s: { stroke: palette[Math.floor(r() * palette.length)], fill: fill ? palette[Math.floor(r() * palette.length)] + '55' : null, sw: 2 } });
  }
  for (let i = 0; i < nConn; i++) specs.push({ id: `c${i}`.padStart(7, '0'), kind: 'connector', z: '', ba: shapeIds[Math.floor(r() * shapeIds.length)], bb: shapeIds[Math.floor(r() * shapeIds.length)], pa: [0, 0], pb: [10, 10], s: { stroke: '#cccccc', sw: 2 } });
  for (let i = 0; i < nFrame; i++) specs.push({ id: `f${i}`.padStart(7, '0'), kind: 'frame', z: '', x: [rnd(0, W - 1200), rnd(0, H - 900)], w: rnd(600, 1200), h: rnd(400, 900), s: { title: `Frame ${i + 1}` } });
  for (let i = 0; i < nText; i++) {
    const words = Array.from({ length: rnd(3, 18) }, () => WORDS[Math.floor(r() * WORDS.length)]).join(' ');
    specs.push({ id: `t${i}`.padStart(7, '0'), kind: 'text', z: '', x: [rnd(0, W - 320), rnd(0, H - 120)], w: rnd(140, 300), h: rnd(40, 100), text: words });
  }
  for (let i = 0; i < nCard; i++) specs.push({ id: `k${i}`.padStart(7, '0'), kind: 'card', z: '', x: [rnd(0, W - 240), rnd(0, H - 140)], w: 220, h: 120, d: { item: `item-${i}`, title: `Note ${i}: ${WORDS[Math.floor(r() * WORDS.length)]} ${WORDS[Math.floor(r() * WORDS.length)]}`, tags: ['ink', 'plan', 'todo'].slice(0, rnd(0, 3)), snippet: Array.from({ length: rnd(4, 12) }, () => WORDS[Math.floor(r() * WORDS.length)]).join(' ') } });
  for (let i = 0; i < nImg; i++) {
    const w = rnd(160, 320);
    specs.push({ id: `m${i}`.padStart(7, '0'), kind: 'image', z: '', x: [rnd(0, W - 340), rnd(0, H - 260)], w, h: Math.round((w * 3) / 4), d: { sha: `gen-${Math.floor(r() * IMAGE_VARIANTS)}` } });
  }
  // interleave the kinds in z: shuffle, then assign fractional keys in order
  for (let i = specs.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [specs[i], specs[j]] = [specs[j]!, specs[i]!];
  }
  const zs = generateNKeysBetween(null, null, specs.length);
  specs.forEach((s, i) => (s.z = zs[i]!));
  const counts: Record<string, number> = {};
  for (const s of specs) counts[s.kind] = (counts[s.kind] ?? 0) + 1;
  return { specs, counts };
}

export function buildSceneDoc(opt: SceneOptions): { cd: CanvasDoc; counts: Record<string, number>; specs: ElementSpec[] } {
  const { specs, counts } = buildScene(opt);
  const cd = new CanvasDoc();
  // one transaction per 500 elements, like an import chunked under the PD-161 update limit
  for (let i = 0; i < specs.length; i += 500) cd.addMany(specs.slice(i, i + 500));
  return { cd, counts, specs };
}
