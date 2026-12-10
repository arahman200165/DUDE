// node out/gen-scene.mjs  (bundled by build.mjs so that one Yjs instance is shared)
import * as Y from 'yjs';
import { writeFileSync, mkdirSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { unflatten, type Fixture, type Stroke } from '../ink/src/types.ts';
import { buildSceneDoc } from './src/scene.ts';
import { CanvasDoc } from './src/doc.ts';

const fx = JSON.parse(readFileSync(process.cwd() + '/../ink/fixtures/big-note20.json', 'utf8')) as Fixture;
const strokes: Stroke[] = fx.strokes.map((s) => {
  const { pts, ...meta } = s;
  return { ...meta, points: unflatten(pts) } as Stroke;
});
const total = Number(process.argv[2] ?? 5000);
const t0 = performance.now();
const { cd, counts, specs } = buildSceneDoc({ strokes, total });
const buildMs = performance.now() - t0;
const upd = Y.encodeStateAsUpdate(cd.doc);
const updV2 = Y.encodeStateAsUpdateV2(cd.doc);
mkdirSync('out', { recursive: true });
writeFileSync(`out/scene-${total}.bin`, upd);
// per-kind contribution: the same elements, one kind at a time
const perKind: Record<string, { n: number; bytes: number; per: number }> = {};
for (const kind of Object.keys(counts)) {
  const d = new CanvasDoc();
  d.addMany(specs.filter((s) => s.kind === kind));
  const b = Y.encodeStateAsUpdate(d.doc).length;
  perKind[kind] = { n: counts[kind]!, bytes: b, per: Math.round((b / counts[kind]!) * 10) / 10 };
}
// load into a fresh doc
const t1 = performance.now();
const d2 = new Y.Doc();
Y.applyUpdate(d2, upd);
const loadMs = performance.now() - t1;
// typical edit update sizes on the loaded doc
const cd2 = new CanvasDoc(d2);
const sizes: Record<string, number> = {};
const measure = (name: string, f: () => void) => {
  let got = 0;
  const h = (u: Uint8Array) => (got += u.length);
  d2.on('update', h);
  f();
  d2.off('update', h);
  sizes[name] = got;
};
const ids = cd2.sortedIds();
const inkIds = ids.filter((i) => cd2.els.get(i)!.get('k') === 'ink');
const shapeId = ids.find((i) => cd2.els.get(i)!.get('k') === 'shape')!;
measure('moveOneElement', () => cd2.move([ids[10]!], 5, 5));
measure('move100Elements', () => cd2.move(ids.slice(100, 200), 5, 5));
measure('move500Elements', () => cd2.move(ids.slice(500, 1000), 5, 5));
measure('reorderOne', () => cd2.reorder(ids[20]!, 'front'));
measure('restyleOneShape', () => cd2.setStyle(shapeId, { fill: '#123456' }));
measure('eraseOneInk', () => cd2.erase([inkIds[3]!]));
measure('erase500Ink', () => cd2.erase(inkIds.slice(10, 510)));
measure('addOneShape', () => cd2.add({ id: 'new1', kind: 'shape', z: 'zz', x: [1, 1], w: 5, h: 5, d: { shape: 'rect' } }));
const afterErase = Y.encodeStateAsUpdate(d2).length;
const res = { total, counts, buildMs: Math.round(buildMs), stateBytes: upd.length, stateBytesV2: updV2.length, stateMiB: +(upd.length / 1048576).toFixed(3), pctOf4MiB: +((upd.length / 4194304) * 100).toFixed(1), bytesPerElement: Math.round(upd.length / total), perKind, loadMs: Math.round(loadMs * 10) / 10, updateBytes: sizes, afterErase510Ink: afterErase };
writeFileSync('out/scene-stats.json', JSON.stringify(res, null, 2));
console.log(JSON.stringify(res, null, 2));
