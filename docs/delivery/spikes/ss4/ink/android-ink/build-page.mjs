// Bundles page.ts (+ the part-A TS brush port) into ONE html file with an inline script and a CSP whose script-src is that script's sha256,
// the same shape as apps/mobile/assets/savesphere-editor/index.html (default-src 'none', no 'wasm-unsafe-eval', connect-src 'none').
// Usage: node build-page.mjs <out.html>
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(resolve(here, '../../../../../../package.json'));
const esbuild = require('esbuild');
const r = await esbuild.build({ entryPoints: [resolve(here, 'page.ts')], bundle: true, minify: true, format: 'iife', target: 'chrome100', write: false, legalComments: 'none' });
const js = r.outputFiles[0].text;
const hash = createHash('sha256').update(js).digest('base64');
const filler = Array.from({ length: 40 }, (_, i) => `<p>Line ${i + 1}: the quick brown fox jumps over the lazy dog, a stand-in for note text above and below the ink block.</p>`).join('\n');
const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'">
<title>ink handoff spike</title>
<style>html,body{margin:0;background:#fff;color:#222;font:14px/1.4 sans-serif}p{margin:6px 10px}
#ink{position:relative;margin:10px;width:340px;height:560px;background:#fff;outline:1px dashed #999}
#dry{position:absolute;left:0;top:0}</style></head>
<body><h3 style="margin:8px 10px">Ink handoff spike</h3>${filler.split('\n').slice(0, 3).join('\n')}
<div id="ink"><canvas id="dry"></canvas></div>
${filler}
<script>${js}</script></body></html>`;
writeFileSync(process.argv[2] ?? resolve(here, 'page.html'), html);
console.log(`page.html ${(html.length / 1024).toFixed(1)} KB, script sha256-${hash}`);
