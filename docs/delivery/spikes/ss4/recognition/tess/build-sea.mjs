// A real Node SEA of the spike bundle, built the way scripts/build-hub-sea.mjs does (sea-config + copy node + postject), without touching the repo build.
import { execFileSync } from 'node:child_process'; import { cpSync, writeFileSync, statSync, rmSync } from 'node:fs'; import path from 'node:path';
const [bundle, exe, withAsset] = process.argv.slice(2);
const cfg = `${exe}.sea.json`, blob = `${exe}.blob`;
writeFileSync(cfg, JSON.stringify({ main: path.resolve(bundle), output: path.resolve(blob), disableExperimentalSEAWarning: true, useCodeCache: false, useSnapshot: false, ...(withAsset === 'asset' ? { assets: { 'fast/eng.traineddata': path.resolve('data/fast/eng.traineddata') } } : {}) }, null, 1));
execFileSync(process.execPath, ['--experimental-sea-config', cfg], { stdio: 'inherit' });
rmSync(exe, { force: true }); cpSync(process.execPath, exe);
execFileSync(process.execPath, [path.resolve('../../../../../node_modules/postject/dist/cli.js'), exe, 'NODE_SEA_BLOB', blob, '--sentinel-fuse', 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2'], { stdio: 'inherit' });
console.log(exe, (statSync(exe).size / 1048576).toFixed(1), 'MiB; blob', (statSync(blob).size / 1048576).toFixed(2), 'MiB');
