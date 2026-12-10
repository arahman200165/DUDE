import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { unflatten, type Fixture, type Stroke } from './types.ts';

export function fixturePath(name: string): string {
  return new URL(`../fixtures/${name}.json`, import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
}

/** Load a fixture; the big ones are generated on demand with `node gen-fixtures.mjs --big`. */
export function loadFixture(name: string): { fx: Fixture; strokes: (Stroke & { page: number })[] } {
  const p = fixturePath(name);
  if (!existsSync(p)) {
    const r = spawnSync(process.execPath, [fixturePath('../gen-fixtures').replace(/\.json$/, '.mjs'), '--big'], { cwd: new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'), stdio: 'inherit' });
    if (r.status !== 0) throw new Error('fixture generation failed');
  }
  const fx = JSON.parse(readFileSync(p, 'utf8')) as Fixture;
  const strokes = fx.strokes.map((s) => {
    const { pts, page, ...meta } = s;
    return { ...meta, page: page ?? 0, points: unflatten(pts) };
  });
  return { fx, strokes };
}
