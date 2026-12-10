// Bundles the Node tools and the browser bench with one shared Yjs instance (the repo root's). esbuild, tiptap and yjs come from the repo root.
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../../../../..');
const require = createRequire(resolve(root, 'package.json'));
const esbuild = require('esbuild');
const alias = { yjs: resolve(root, 'node_modules/yjs/dist/yjs.mjs') };
const which = process.argv[2] ?? 'all';
if (which === 'all' || which === 'node') {
  await esbuild.build({ entryPoints: { 'gen-scene': resolve(here, 'gen-scene.ts') }, bundle: true, platform: 'node', format: 'esm', outdir: resolve(here, 'out'), outExtension: { '.js': '.mjs' }, alias, external: [], logLevel: 'warning', banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" } });
  console.log('built out/gen-scene.mjs');
}
if (which === 'all' || which === 'bench') {
  const r = await esbuild.build({ entryPoints: [resolve(here, 'bench/bench-entry.ts')], bundle: true, minify: true, format: 'iife', target: 'chrome120', write: false, legalComments: 'none', alias, define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'warning', metafile: true });
  const js = r.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
  writeFileSync(resolve(here, 'out/bench.js'), js);
  const scenePath = resolve(here, 'out/scene-5000.bin');
  const b64 = existsSync(scenePath) ? readFileSync(scenePath).toString('base64') : '';
  const html = readFileSync(resolve(here, 'bench/template.html'), 'utf8').replace('/*SCENE*/', () => `window.__SCENE_B64="${b64}";`).replace('/*BENCH*/', () => js);
  writeFileSync(resolve(here, 'out/bench.html'), html);
  console.log(`bench.html ${(html.length / 1024).toFixed(0)} KB (bundle ${(js.length / 1024).toFixed(0)} KB min)`);
}
if (which === 'all' || which === 'ime') {
  const r = await esbuild.build({ entryPoints: [resolve(here, 'bench/ime-entry.ts')], bundle: true, minify: true, format: 'iife', target: 'chrome120', write: false, legalComments: 'none', alias, define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'warning', metafile: true });
  const js = r.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
  writeFileSync(resolve(here, 'out/ime.html'), readFileSync(resolve(here, 'bench/ime.html'), 'utf8').replace('/*IME*/', () => js));
  console.log(`ime.html ${(js.length / 1024).toFixed(0)} KB bundle (tiptap + yjs + collaboration)`);
}
if (which === 'excalidraw-scene') {
  await esbuild.build({ entryPoints: { 'gen-excalidraw': resolve(here, 'gen-excalidraw.ts') }, bundle: true, platform: 'node', format: 'esm', outdir: resolve(here, 'out'), outExtension: { '.js': '.mjs' }, alias, logLevel: 'warning', banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" } });
}
