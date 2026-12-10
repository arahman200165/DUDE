import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';

const packageDir = import.meta.dirname;
const root = path.resolve(packageDir, '..', '..');
const output = path.join(root, 'apps', 'mobile', 'assets', 'savesphere-editor', 'index.html');
const require = createRequire(import.meta.url);

/** The WebView page may load nothing and talk to nothing: scripts only by hash, fonts and images only as data. */
const csp = script =>
  `default-src 'none'; script-src 'sha256-${script}'; style-src 'unsafe-inline'; font-src data:; img-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'`;

/** KaTeX CSS with its `woff2` faces inlined as data URIs; the `woff` and `ttf` fallbacks are dropped (Android WebView reads woff2). */
function katexCss() {
  const dist = path.dirname(require.resolve('katex/dist/katex.min.css'));
  const css = readFileSync(path.join(dist, 'katex.min.css'), 'utf8');
  return css.replace(/src:url\((fonts\/[^)]+\.woff2)\) format\("woff2"\)[^}]*/g, (_match, file) => {
    const data = readFileSync(path.join(dist, file)).toString('base64');
    return `src:url(data:font/woff2;base64,${data}) format("woff2")`;
  });
}

/**
 * KaTeX stays a dynamic import: with the `iife` format esbuild folds the module into the same file, still evaluated
 * only when a note first renders math, so the output is one self-contained HTML file with no chunk to resolve.
 */
export async function buildWebviewHtml() {
  const result = await build({
    entryPoints: [path.join(packageDir, 'src', 'webview-entry.ts')],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: ['chrome100'],
    minify: true,
    legalComments: 'none',
    charset: 'ascii',
    logLevel: 'silent',
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  // `</script` inside the bundle would end the inline script.
  const js = result.outputFiles[0].text.replaceAll('</script', '<\\/script').replaceAll('<!--', '<\\!--');
  const hash = createHash('sha256').update(js).digest('base64');
  const css = readFileSync(path.join(packageDir, 'src', 'webview.css'), 'utf8').trim();
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
    `<meta http-equiv="Content-Security-Policy" content="${csp(hash)}">`,
    '<title>SaveSphere editor</title>',
    `<style>${katexCss()}${css}</style>`,
    '</head>',
    '<body>',
    '<div id="editor"></div>',
    `<script>${js}</script>`,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const html = await buildWebviewHtml();
  if (process.argv.includes('--check')) {
    let current = '';
    try {
      current = readFileSync(output, 'utf8');
    } catch {}
    if (current !== html) throw new Error('apps/mobile/assets/savesphere-editor/index.html is stale; run npm run build:webview -w @dude-devtools/savesphere-editor and commit it.');
    console.log('SaveSphere WebView bundle is fresh.');
  } else {
    mkdirSync(path.dirname(output), { recursive: true });
    writeFileSync(output, html);
    const raw = Buffer.byteLength(html);
    console.log(`SaveSphere WebView bundle: ${raw} bytes raw, ${gzipSync(html, { level: 9 }).length} bytes gzip -> ${path.relative(root, output)}`);
  }
}
