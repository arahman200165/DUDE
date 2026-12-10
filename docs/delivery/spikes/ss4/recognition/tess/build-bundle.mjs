// esbuild settings copied from scripts/build-hub.mjs (bundle, node, cjs, node24) + `.traineddata` as an embedded binary.
import { build } from 'esbuild'; import { statSync } from 'node:fs';
const out = process.argv[2] || 'bundle-out/spike-hub.cjs'; const embed = process.argv[3] !== 'noembed';
const r = await build({ entryPoints: ['tess/bundle-entry.cjs'], bundle: true, platform: 'node', format: 'cjs', target: 'node24', outfile: out, loader: { '.traineddata': 'binary' }, external: embed ? ['@napi-rs/canvas'] : ['@napi-rs/canvas', '../data/fast/eng.traineddata'], logLevel: 'warning', metafile: true });
console.log(out, (statSync(out).size / 1048576).toFixed(2), 'MiB');
const sizes = Object.entries(r.metafile.outputs[out].inputs).map(([k, v]) => [k, v.bytesInOutput]).sort((a, b) => b[1] - a[1]).slice(0, 8);
for (const [k, v] of sizes) console.log('  ', (v / 1048576).toFixed(2).padStart(6), 'MiB', k);
