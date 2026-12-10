// Build-time gate for the prerendered public site (Phase 32-DX D6, PD-207): the `pages` build produces one
// static `index.html` per public route, listed in sitemap.xml. A crawler sees exactly that HTML, so this fails
// the build when a page is missing, indexable-but-empty, duplicated or inconsistent, rather than letting a
// regression ship silently (the browser app replaces the prerendered DOM, so nothing else would notice).
//
// Checks, per sitemap URL: the file `<path>/index.html` exists; exactly one canonical equal to the sitemap URL;
// a non-empty title unique across the site; a meta description; og:url equal to the canonical; exactly one
// parseable application/ld+json script; no robots noindex; visible text inside <app-root> and an <h1>; no
// stylesheet deferred to after first paint. Angular's critical-CSS inliner (Beasties) cannot match the
// `:root:not([data-theme=...])` theme-token selectors, so it would drop them and the page would paint untokened
// and then shift (PageSpeed CLS 0.82): the pages build sets `inlineCritical: false` and this keeps it that way.
// Site-wide: every index.html under tools/ is listed in the sitemap (and vice versa); 404.html is the
// client-rendered shell and carries no spa-github-pages redirect script; ngsw.json precaches no prerendered page.
//
// 404.html decision: it is a copy of index.csr.html, which carries the landing canonical
// (`https://dudetools.top/`) so it is valid when GitHub Pages serves it for an unknown URL (the app re-points the
// head once it boots). The landing canonical is therefore accepted; a canonical for any other URL (a tool page)
// would make every unknown URL claim to be that page, so that fails.
//
// Usage: node scripts/check-prerender.mjs [distDir] (run as a postbuild step of the pages build only)

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MIN_VISIBLE_TEXT = 40;

/** Every `<loc>` URL of a sitemap.xml document. */
export function parseSitemapLocs(xml) {
  return [...xml.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/g)].map((match) => match[1]);
}

/** The path (with a trailing slash) of a sitemap URL, relative to the site origin: `/tools/json/`. */
export function sitemapUrlToRelativeDir(url) {
  const { pathname } = new URL(url);
  const withSlash = pathname.endsWith('/') ? pathname : `${pathname}/`;
  return withSlash.replace(/^\/+/, '');
}

function decodeEntities(value) {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function parseAttributes(tag) {
  const attributes = {};
  for (const match of tag.matchAll(/([^\s=<>/"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
    attributes[match[1].toLowerCase()] = decodeEntities(match[2] ?? match[3] ?? match[4] ?? '');
  }
  return attributes;
}

/** Attribute maps of every `<tag ...>` in the document. */
function findTags(html, tagName) {
  return [...html.matchAll(new RegExp(`<${tagName}\\b([^>]*)>`, 'gi'))].map((match) => parseAttributes(match[1]));
}

/** Extracts the head facts of one HTML document that the checks need. */
export function extractHeadFacts(html) {
  const titles = [...html.matchAll(/<title\b[^>]*>([\s\S]*?)<\/title>/gi)].map((match) => decodeEntities(match[1]).trim());
  const links = findTags(html, 'link');
  const metas = findTags(html, 'meta');
  const jsonLd = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
    .filter((match) => parseAttributes(match[1]).type === 'application/ld+json')
    .map((match) => match[2]);
  return {
    titles,
    asyncStylesheets: links
      .filter((link) => (link.rel ?? '').toLowerCase().split(/\s+/).includes('stylesheet'))
      .filter((link) => 'data-beasties-media' in link || (link.media ?? '').toLowerCase() === 'print')
      .map((link) => link.href ?? ''),
    canonicals: links.filter((link) => (link.rel ?? '').toLowerCase().split(/\s+/).includes('canonical')).map((link) => link.href ?? ''),
    descriptions: metas.filter((meta) => (meta.name ?? '').toLowerCase() === 'description').map((meta) => meta.content ?? ''),
    ogUrls: metas.filter((meta) => meta.property === 'og:url').map((meta) => meta.content ?? ''),
    robots: metas.filter((meta) => (meta.name ?? '').toLowerCase() === 'robots').map((meta) => meta.content ?? ''),
    jsonLd,
  };
}

/** Visible text and heading count inside `<app-root>`: scripts, styles and tags stripped. */
export function extractBodyFacts(html) {
  const start = html.search(/<app-root\b/i);
  if (start === -1) return { text: '', h1Count: 0 };
  const afterOpen = html.indexOf('>', start) + 1;
  const end = html.lastIndexOf('</app-root>');
  const inner = html.slice(afterOpen, end === -1 ? undefined : end);
  const text = decodeEntities(
    inner
      .replace(/<(script|style|template)\b[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/\s+/g, ' ')
    .trim();
  return { text, h1Count: (inner.match(/<h1\b/gi) ?? []).length };
}

/** Problems with one prerendered page (empty when it is sound). `url` is the sitemap URL the page must canonicalise to. */
export function checkPage(html, url) {
  const problems = [];
  const head = extractHeadFacts(html);
  if (head.canonicals.length !== 1) problems.push(`expected exactly one canonical, found ${head.canonicals.length}`);
  else if (head.canonicals[0] !== url) problems.push(`canonical ${head.canonicals[0]} does not equal the sitemap URL ${url}`);
  if (head.titles.length !== 1 || head.titles[0] === '') problems.push('missing or empty <title>');
  if (!head.descriptions.some((description) => description.trim() !== '')) problems.push('missing meta description');
  if (head.ogUrls.length !== 1 || head.ogUrls[0] !== head.canonicals[0]) problems.push(`og:url (${head.ogUrls.join(', ') || 'missing'}) does not equal the canonical`);
  if (head.jsonLd.length !== 1) problems.push(`expected exactly one application/ld+json script, found ${head.jsonLd.length}`);
  else {
    try {
      JSON.parse(head.jsonLd[0]);
    } catch (error) {
      problems.push(`application/ld+json does not parse (${error.message})`);
    }
  }
  if (head.robots.some((value) => /noindex/i.test(value))) problems.push('robots noindex on a sitemap page');
  if (head.asyncStylesheets.length > 0) problems.push(`stylesheet loads after first paint (${head.asyncStylesheets.join(', ')}): critical-CSS inlining drops the theme tokens and the page shifts`);
  const body = extractBodyFacts(html);
  if (body.text.length < MIN_VISIBLE_TEXT) problems.push(`<app-root> has no visible text (${body.text.length} characters)`);
  if (body.h1Count < 1) problems.push('no <h1> inside <app-root>');
  return problems;
}

/** Problems with a 404.html: no spa-github-pages redirect script, no canonical for a page other than the landing. */
export function check404(html, landingUrl) {
  const problems = [];
  if (/spa-github-pages|l\.pathname|l\.search\.slice|\?\/\S*\?\//.test(html)) problems.push('contains a spa-github-pages style redirect script');
  for (const canonical of extractHeadFacts(html).canonicals) {
    if (canonical !== landingUrl) problems.push(`canonical ${canonical} points at a page other than the landing page`);
  }
  return problems;
}

/** Service worker URLs (any asset group) that are prerendered pages rather than the application shell. */
export function prerenderedUrlsInNgsw(ngsw) {
  return (ngsw.assetGroups ?? []).flatMap((group) =>
    (group.urls ?? []).filter((url) => /(^|\/)index\.html$/.test(url)).map((url) => `${group.name}: ${url}`),
  );
}

function listIndexFiles(dir, base = dir) {
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...listIndexFiles(full, base));
    else if (entry.name === 'index.html') found.push(path.relative(base, dir).split(path.sep).join('/'));
  }
  return found;
}

function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const browserDir = path.resolve(root, process.argv[2] ?? 'dist/dude-devtools/browser');
  // Only the `pages` configuration prerenders (it is the one that writes index.csr.html). The electron and hub builds also run the `postbuild`
  // chain (the CI package job builds with `npm run build -- --configuration production,electron`), so skip them, as check-cache-budget does.
  if (!existsSync(path.join(browserDir, 'index.csr.html'))) {
    console.log(`No ${path.relative(root, path.join(browserDir, 'index.csr.html'))} (this build configuration does not prerender) — skipping the prerender check.`);
    return;
  }
  const failures = [];
  const fail = (scope, message) => failures.push(`${scope}: ${message}`);

  const sitemapPath = path.join(browserDir, 'sitemap.xml');
  if (!existsSync(sitemapPath)) {
    console.error(`check-prerender: ${path.relative(root, sitemapPath)} not found - is this the pages build output?`);
    process.exit(1);
  }
  const locs = parseSitemapLocs(readFileSync(sitemapPath, 'utf8'));
  if (locs.length === 0) fail('sitemap.xml', 'lists no URLs');
  const origin = locs.length > 0 ? new URL(locs[0]).origin : '';
  const titles = new Map();

  for (const url of locs) {
    const relDir = sitemapUrlToRelativeDir(url);
    const file = path.join(browserDir, relDir, 'index.html');
    if (!existsSync(file) || !statSync(file).isFile()) {
      fail(url, `${path.join(relDir, 'index.html')} does not exist`);
      continue;
    }
    const html = readFileSync(file, 'utf8');
    for (const problem of checkPage(html, url)) fail(url, problem);
    const [title] = extractHeadFacts(html).titles;
    if (title) titles.set(title, [...(titles.get(title) ?? []), url]);
  }
  for (const [title, urls] of titles) {
    if (urls.length > 1) fail(urls.join(', '), `duplicate <title> "${title}"`);
  }

  // Every prerendered page under tools/ must be a sitemap page, and every sitemap tools/ page must exist (above).
  const sitemapToolPages = new Set(locs.map(sitemapUrlToRelativeDir).filter((dir) => dir.startsWith('tools/')).map((dir) => dir.replace(/\/$/, '')));
  const prerenderedToolPages = new Set(listIndexFiles(path.join(browserDir, 'tools'), browserDir).filter((dir) => dir.startsWith('tools')));
  if (prerenderedToolPages.size !== sitemapToolPages.size) {
    fail('tools/', `${prerenderedToolPages.size} prerendered index.html files but ${sitemapToolPages.size} sitemap URLs`);
  }
  for (const dir of prerenderedToolPages) {
    if (!sitemapToolPages.has(dir)) fail(`${dir}/index.html`, 'is prerendered but not listed in sitemap.xml');
  }

  const notFoundPath = path.join(browserDir, '404.html');
  if (!existsSync(notFoundPath)) fail('404.html', 'does not exist');
  else for (const problem of check404(readFileSync(notFoundPath, 'utf8'), `${origin}/`)) fail('404.html', problem);

  const ngswPath = path.join(browserDir, 'ngsw.json');
  if (existsSync(ngswPath)) {
    for (const entry of prerenderedUrlsInNgsw(JSON.parse(readFileSync(ngswPath, 'utf8')))) fail('ngsw.json', `precaches a prerendered page (${entry})`);
  }

  if (failures.length > 0) {
    console.error(`check-prerender: ${failures.length} problem(s) in the prerendered site:`);
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exit(1);
  }
  console.log(`check-prerender: ${locs.length} sitemap pages OK (${sitemapToolPages.size} under tools/), unique titles, 404.html and ngsw.json clean.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
