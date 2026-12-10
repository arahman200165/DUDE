// Same 5,000-element scene (same seed, same fixture strokes) as a neutral JSON for the Excalidraw comparison page.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { unflatten, type Fixture, type Stroke } from '../ink/src/types.ts';
import { buildScene } from './src/scene.ts';
import { decodeInk, toMatrix } from './src/doc.ts';

const fx = JSON.parse(readFileSync(process.cwd() + '/../ink/fixtures/big-note20.json', 'utf8')) as Fixture;
const strokes: Stroke[] = fx.strokes.map((s) => { const { pts, ...meta } = s; return { ...meta, points: unflatten(pts) } as Stroke; });
const { specs } = buildScene({ strokes, total: 5000 });
const out = specs.map((s) => {
  const m = toMatrix(s.x);
  if (s.kind === 'ink') {
    const dec = decodeInk(s.d as Uint8Array);
    return { kind: 'ink', color: s.c ?? 'auto', size: dec.size, pts: dec.points.map((p) => [Math.round((p.x + m[4]) * 100) / 100, Math.round((p.y + m[5]) * 100) / 100, Math.round(p.pressure * 100) / 100]) };
  }
  return { kind: s.kind, x: m[4], y: m[5], w: s.w ?? 0, h: s.h ?? 0, d: s.d, s: s.s, text: s.text, ba: s.ba, bb: s.bb, id: s.id };
});
mkdirSync('excalidraw/out', { recursive: true });
writeFileSync('excalidraw/out/scene-ex.json', JSON.stringify(out));
console.log('elements', out.length);
