// Build-size probe for the SaveSphere editor (Milestone 861, PD-163): bundles the editor package with esbuild and reports
// the editor chunk, the lazy KaTeX chunk, the KaTeX stylesheet and its fonts, compared with the offline budgets.
// Run `npm run build:packages` first (the probe bundles packages/savesphere-editor/dist). Usage: node scripts/measure-savesphere-editor-size.mjs
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { build } from 'esbuild';

const root = path.resolve(import.meta.dirname, '..');
const kib = n => `${(n / 1024).toFixed(1)} KiB`;
const sizes = bytes => ({ raw: bytes.length, gzip: gzipSync(bytes).length, brotli: brotliCompressSync(bytes).length });
const entry = path.join(root, 'packages/savesphere-editor/dist/index.js');

async function bundle(splitting) {
  const outdir = path.join(root, 'node_modules/.cache/savesphere-editor-probe', splitting ? 'split' : 'single');
  const result = await build({
    entryPoints: [entry], bundle: true, format: 'esm', platform: 'browser', target: 'es2022', minify: true, splitting,
    outdir, write: false, metafile: true, logLevel: 'error', treeShaking: true,
  });
  return result.outputFiles.map(file => ({ name: path.basename(file.path), ...sizes(file.contents), katex: /katex/i.test(Object.keys(result.metafile.outputs[path.relative(root, file.path).replaceAll('\\', '/')]?.inputs ?? {}).join(' ')) }));
}

const split = await bundle(true);
console.log('Editor bundle with code splitting (the web build shape):');
for (const f of split) console.log(`  ${f.name.padEnd(28)} raw ${kib(f.raw).padStart(10)}  gzip ${kib(f.gzip).padStart(10)}  brotli ${kib(f.brotli).padStart(10)}${f.katex ? '  [contains KaTeX]' : ''}`);
const katexChunks = split.filter(f => f.katex && !/^index\./.test(f.name));
const single = await bundle(false);
console.log(`Single-file bundle (the Android WebView shape): raw ${kib(single[0].raw)}, gzip ${kib(single[0].gzip)}, brotli ${kib(single[0].brotli)}`);

const dist = path.join(root, 'node_modules/katex/dist');
const css = readFileSync(path.join(dist, 'katex.min.css'));
const woff2 = readdirSync(path.join(dist, 'fonts')).filter(f => f.endsWith('.woff2')).map(f => statSync(path.join(dist, 'fonts', f)).size);
const fontBytes = woff2.reduce((a, b) => a + b, 0);
const chunkRaw = katexChunks.reduce((a, f) => a + f.raw, 0);
console.log(`KaTeX lazy chunk(s): ${katexChunks.length}, raw ${kib(chunkRaw)}; katex.min.css ${kib(css.length)}; ${woff2.length} woff2 fonts ${kib(fontBytes)}`);
console.log(`KaTeX lazy total (chunk + css + woff2): ${kib(chunkRaw + css.length + fontBytes)}`);
console.log('Budgets: scripts/check-cache-budget.mjs fails only the prefetched "app" group (800 kB: main-*.js, *.css at the root, shell assets); lazy groups (chunk-*.js, assets: woff2) are reported, not capped. angular.json: anyScript 2.4 MB warn / 3 MB error per script, anyComponentStyle 6.5/8 kB.');
console.log(`Requirement: the KaTeX stylesheet must not be a root /*.css file (it would join the prefetched app group: ${kib(css.length)} of 800 kB); load it with the lazy chunk.`);
