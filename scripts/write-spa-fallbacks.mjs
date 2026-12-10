// Writes the GitHub Pages SPA fallback into the web build: `404.html`, a copy of the client-rendered application shell.
// GitHub Pages serves 404.html (status 404) for any path with no file, so an unknown or non-prerendered route such as
// /tools/some-tool boots the Angular app, whose router then renders the requested URL. This replaces the spa-github-pages
// redirect trick (Milestone 930, PD-206).
//
// The `pages` build configuration (static prerender) emits the shell as `index.csr.html` because `index.html` is a prerendered
// page; a build without prerender has only `index.html`, which already is the shell. 404.html is deliberately outside the
// service worker's asset groups (scripts/check-cache-budget.mjs allowlists it).
//
// `app/index.html` is the same shell: `/app` (the Deck and the installed PWA's start_url, PD-210) is never prerendered, and GitHub Pages must
// answer it with a 200 rather than the 404.html fallback status.
//
// Usage: node scripts/write-spa-fallbacks.mjs [distDir]  (postbuild, before generate-offline-map.mjs)

import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BROWSER_DIR = path.resolve(ROOT, process.argv[2] ?? 'dist/dude-devtools/browser');

const shell = ['index.csr.html', 'index.html'].find((name) => existsSync(path.join(BROWSER_DIR, name)));
if (!shell) {
  console.error(`ERROR: no index.csr.html or index.html in ${path.relative(ROOT, BROWSER_DIR)}; build first.`);
  process.exit(1);
}
copyFileSync(path.join(BROWSER_DIR, shell), path.join(BROWSER_DIR, '404.html'));
console.log(`Wrote 404.html (copy of ${shell}).`);
mkdirSync(path.join(BROWSER_DIR, 'app'), { recursive: true });
copyFileSync(path.join(BROWSER_DIR, shell), path.join(BROWSER_DIR, 'app', 'index.html'));
console.log(`Wrote app/index.html (copy of ${shell}).`);
