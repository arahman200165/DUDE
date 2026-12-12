import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';

const packageDir = import.meta.dirname;
const root = path.resolve(packageDir, '..', '..');
const output = path.join(root, 'apps', 'mobile', 'assets', 'savesphere-pdf', 'index.html');
const require = createRequire(import.meta.url);

/**
 * The PDF page's CSP (32-SS4, Milestone 979, PD-225): the editor's lockdown (nothing loads, scripts only by hash, fonts and images only as data or blob) plus exactly two additions the spike proved
 * necessary: `worker-src blob:` for pdf.js's worker and `connect-src https://pdf-blob.invalid`, the one origin the native `WebViewClient` wrapper answers (every other http(s) request is refused 403 natively).
 */
export const PDF_BLOB_ORIGIN = 'https://pdf-blob.invalid';
const csp = script =>
  `default-src 'none'; script-src 'sha256-${script}'; worker-src blob:; style-src 'unsafe-inline'; font-src data:; img-src data: blob:; connect-src ${PDF_BLOB_ORIGIN}; form-action 'none'; base-uri 'none'`;

/**
 * pdf.js 6.5.438's LEGACY worker as a classic script (Milestone 965): the modern build needs `Map.prototype.getOrInsertComputed` (Chromium 133 WebViews lack it), and a module worker from a
 * `blob:` URL fails under the `about:blank` origin, whereas the same code as a classic worker works with `import.meta.url` replaced by `self.location.href` and the trailing `export` removed.
 */
export function classicWorkerSource() {
  const file = require.resolve('pdfjs-dist/legacy/build/pdf.worker.min.mjs');
  let worker = readFileSync(file, 'utf8');
  worker = worker.replaceAll('import.meta.url', 'self.location.href');
  const before = worker;
  worker = worker.replace(/export\s*\{\s*WorkerMessageHandler\s*\};?\s*$/, '');
  if (worker === before) throw new Error('The pdf.js worker no longer ends with `export { WorkerMessageHandler }`; update classicWorkerSource.');
  if (/\bimport\.meta\b/.test(worker) || /(^|[;}\n])\s*export\s*[{*]/.test(worker) || /(^|[;}\n])\s*import\s*[{*"']/.test(worker)) throw new Error('The classic pdf.js worker still has module syntax.');
  return worker;
}

export async function buildPdfWebviewHtml() {
  const worker = classicWorkerSource();
  const result = await build({
    entryPoints: [path.join(packageDir, 'src', 'pdf-webview-entry.ts')],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: ['chrome100'],
    minify: true,
    legalComments: 'none',
    charset: 'ascii',
    logLevel: 'silent',
    define: { __PDF_WORKER__: JSON.stringify(worker), 'process.env.NODE_ENV': '"production"' },
  });
  // `</script` inside the bundle would end the inline script.
  const js = result.outputFiles[0].text.replaceAll('</script', '<\\/script').replaceAll('<!--', '<\\!--');
  const hash = createHash('sha256').update(js).digest('base64');
  const css = readFileSync(path.join(packageDir, 'src', 'pdf-webview.css'), 'utf8').trim();
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
    `<meta http-equiv="Content-Security-Policy" content="${csp(hash)}">`,
    '<title>SaveSphere PDF</title>',
    `<style>${css}</style>`,
    '</head>',
    '<body>',
    '<div id="viewer"></div>',
    `<script>${js}</script>`,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const html = await buildPdfWebviewHtml();
  if (process.argv.includes('--check')) {
    let current = '';
    try {
      current = readFileSync(output, 'utf8');
    } catch {}
    if (current !== html) throw new Error('apps/mobile/assets/savesphere-pdf/index.html is stale; run npm run build:pdf-webview -w @dude-devtools/savesphere-editor and commit it.');
    console.log('SaveSphere PDF WebView bundle is fresh.');
  } else {
    mkdirSync(path.dirname(output), { recursive: true });
    writeFileSync(output, html);
    const raw = Buffer.byteLength(html);
    console.log(`SaveSphere PDF WebView bundle: ${raw} bytes raw, ${gzipSync(html, { level: 9 }).length} bytes gzip -> ${path.relative(root, output)}`);
  }
}
