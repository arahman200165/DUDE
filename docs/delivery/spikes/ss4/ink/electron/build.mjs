// Bundles harness.ts (with the part-A TS brush renderer) into one self-contained pen-latency.html.
// Usage: node build.mjs     (esbuild comes from the repo root node_modules)
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(resolve(here, '../../../../../../package.json'));
const esbuild = require('esbuild');
const r = await esbuild.build({ entryPoints: [resolve(here, 'harness.ts')], bundle: true, minify: true, format: 'iife', target: 'chrome120', write: false, legalComments: 'none' });
const js = r.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
const html = readFileSync(resolve(here, 'template.html'), 'utf8').replace('/*HARNESS*/', () => js);
writeFileSync(resolve(here, 'pen-latency.html'), html);
console.log(`pen-latency.html ${(html.length / 1024).toFixed(1)} KB (harness ${(js.length / 1024).toFixed(1)} KB)`);
