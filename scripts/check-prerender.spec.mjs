import assert from 'node:assert/strict';
import { test } from 'node:test';
import { check404, checkPage, parseSitemapLocs, prerenderedUrlsInNgsw, sitemapUrlToRelativeDir } from './check-prerender.mjs';

const url = 'https://dudetools.top/tools/json/';
const page = ({ head = '', body = '<main><h1>JSON Formatter</h1><p>Format, minify and validate JSON in your browser.</p></main>' } = {}) =>
  `<!DOCTYPE html><html><head><title>JSON</title><meta name="description" content="d"><link rel="canonical" href="${url}">` +
  `<meta property="og:url" content="${url}"><script type="application/ld+json">{"@type":"WebApplication"}</script>${head}</head>` +
  `<body><app-root>${body}</app-root><script>var x = 1;</script></body></html>`;

test('sitemap URLs map to a directory under the site root', () => {
  const xml = '<urlset><url><loc>https://dudetools.top/</loc></url><url><loc> https://dudetools.top/tools/json/ </loc></url></urlset>';
  assert.deepEqual(parseSitemapLocs(xml), ['https://dudetools.top/', url]);
  assert.equal(sitemapUrlToRelativeDir('https://dudetools.top/'), '');
  assert.equal(sitemapUrlToRelativeDir(url), 'tools/json/');
});

test('a sound page has no problems and each defect is reported', () => {
  assert.deepEqual(checkPage(page(), url), []);
  assert.match(checkPage(page().replace(url + '">', 'https://dudetools.top/tools/x/">'), url).join('|'), /canonical/);
  assert.match(checkPage(page({ head: '<meta name="robots" content="noindex">' }), url).join('|'), /noindex/);
  assert.match(checkPage(page({ body: '<main><p>No heading here but plenty of visible text to pass the length check.</p></main>' }), url).join('|'), /<h1>/);
  assert.match(checkPage(page({ body: '<h1>Hi</h1>' }), url).join('|'), /no visible text/);
  assert.match(checkPage(page().replace('{"@type":"WebApplication"}', '{oops'), url).join('|'), /does not parse/);
  assert.match(checkPage(page().replace('<meta name="description" content="d">', ''), url).join('|'), /description/);
});

test('a stylesheet deferred past first paint (critical-CSS inlining) is reported; a blocking one is not', () => {
  assert.deepEqual(checkPage(page({ head: '<link rel="stylesheet" href="styles.css">' }), url), []);
  const deferred = '<style>:root{}</style><link rel="stylesheet" href="styles.css" media="print" data-beasties-media="all">';
  assert.match(checkPage(page({ head: deferred }), url).join('|'), /stylesheet loads after first paint/);
});

test('404.html may carry the landing canonical but no redirect script or tool canonical', () => {
  const landing = 'https://dudetools.top/';
  assert.deepEqual(check404(`<link rel="canonical" href="${landing}">`, landing), []);
  assert.equal(check404(`<link rel="canonical" href="${url}">`, landing).length, 1);
  assert.equal(check404('<script>/* spa-github-pages */</script>', landing).length, 1);
});

test('only the application shell may be precached by the service worker', () => {
  assert.deepEqual(prerenderedUrlsInNgsw({ assetGroups: [{ name: 'app', urls: ['/index.csr.html', '/main.js'] }] }), []);
  assert.deepEqual(prerenderedUrlsInNgsw({ assetGroups: [{ name: 'app', urls: ['/tools/json/index.html'] }] }), ['app: /tools/json/index.html']);
});
