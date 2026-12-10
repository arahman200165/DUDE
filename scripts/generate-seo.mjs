// Generates the public SEO data (PD-207 to PD-209, Phase 32-DX Track D3) from the tool manifests, so the prerendered pages, the sitemap and
// robots.txt can never drift from the registry:
// - apps/web/src/app/core/seo/seo-pages.generated.ts: the page data of every web-capable tool (SEO_TOOL_PAGES), the eight category pages
//   (SEO_CATEGORIES), the desktop-only tools listed on /desktop (SEO_DESKTOP_ONLY_TOOLS) and their counts.
// - apps/web/public/sitemap.xml and apps/web/public/robots.txt.
//
// Scope (PD-208): a tool gets a public page when it works in the web build, i.e. its manifest declares no platform capability with
// `web: 'unavailable'`, plus the tools on SEO_WEB_ALLOW_LIST. Everything else is desktop-only and is listed on /desktop.
// Copy (PD-209): the optional literal-only `<id>/<id>.seo.ts` file next to the manifest (not the manifest itself, so the browser bundle never carries the copy) wins field by field; every missing field is derived from the title,
// description and io. The output is deterministic (no timestamps), so `npm run check:generated` can compare it.
//
// Usage: node scripts/generate-seo.mjs (chained into `npm run generate:registry`)
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { readManifests, readSeoCopies } from './tool-manifests.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const PAGES_PATH = path.join(ROOT, 'apps/web/src/app/core/seo/seo-pages.generated.ts');
const SCOPE_PATH = path.join(ROOT, 'apps/web/src/app/core/seo/seo-scope.generated.ts');
const SITEMAP_PATH = path.join(ROOT, 'apps/web/public/sitemap.xml');
const ROBOTS_PATH = path.join(ROOT, 'apps/web/public/robots.txt');

export const SEO_ORIGIN = 'https://dudetools.top';
/**
 * Canonical URLs end with a slash (`https://dudetools.top/tools/json/`): GitHub Pages serves a prerendered route from
 * `tools/json/index.html` and 301-redirects the slash-less form to it, so the slash form is the one that answers directly.
 * The sitemap and (next milestone) every canonical link and breadcrumb use it consistently.
 */
export const SEO_CANONICAL_TRAILING_SLASH = true;

/**
 * Tools that declare a `web: 'unavailable'` platform capability but are still useful in the web build (the rest of the tool works), so they
 * keep a public page; each such page lists the unavailable parts as `desktopNotes`. Everything else with an unavailable capability is
 * desktop-only (PD-208). A stale id here fails the generator.
 */
export const SEO_WEB_ALLOW_LIST = ['regex', 'markdown-workspace', 'git-diff', 'hash-manifest', 'html-preview'];

export const SEO_LIMITS = { headline: 70, descriptionMin: 50, descriptionMax: 160, intro: 400, stepsMin: 2, stepsMax: 6, faq: 6 };

/** One sentence per category, factual and about what the category's web tools do. */
const CATEGORY_DESCRIPTIONS = {
  data: 'Convert, query, validate and inspect structured data such as JSON, YAML, CSV, XML, TOML and SQL, right in your browser.',
  text: 'Clean up, compare, transform and inspect text: case conversion, diffs, find and replace, slugs, placeholder text and Unicode tools.',
  encoding: 'Encode, decode and convert values: Base64, URL and HTML encoding, number bases, hex, color spaces, QR codes and barcodes.',
  security: 'Hash, sign, generate and inspect security material such as passwords, JWTs, keys and certificates, locally in your browser.',
  'date-time': 'Convert timestamps and time zones, calculate dates and durations, and read cron schedules and recurrence rules.',
  web: 'Build, inspect and debug the pieces of the web: URLs, HTTP headers and requests, cookies, CORS and CSP policies, and user agents.',
  developer: 'Test, format and generate code and configuration: regular expressions, CSS builders, subnet calculators, formatters and other everyday developer utilities.',
  documents: 'Work with Markdown, rich text, SVG and images: preview and edit documents, resize, crop, compress and convert images, and read their metadata.',
};

const IO_NOUNS = { text: 'text', json: 'JSON', bytes: 'bytes', file: 'files', table: 'tabular data', url: 'URLs', 'http-response': 'HTTP responses' };

const joinList = (items) => (items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} or ${items.at(-1)}`);
const noun = (types) => joinList(types.map((type) => IO_NOUNS[type] ?? type));
const ensureSentence = (text) => (/[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`);

/** True when the manifest declares a platform capability that does not work on the web at all. */
export function hasWebUnavailable(metadata) {
  return (metadata.capabilities ?? []).some((capability) => capability.kind === 'platform' && capability.web === 'unavailable');
}

/** PD-208: the tools that get a public page. */
export function isInScope(metadata) {
  return !hasWebUnavailable(metadata) || SEO_WEB_ALLOW_LIST.includes(metadata.id);
}

/** Problems with a tool's hand-written `.seo.ts` copy against SEO_LIMITS; empty means valid. */
export function validateSeoCopy(seo) {
  const problems = [];
  const L = SEO_LIMITS;
  const known = ['headline', 'description', 'intro', 'steps', 'faq'];
  for (const key of Object.keys(seo)) if (!known.includes(key)) problems.push(`unknown field "${key}"`);
  const text = (value, name) => {
    if (typeof value !== 'string' || value.trim() !== value || value === '') problems.push(`${name} must be a non-empty, trimmed string`);
  };
  if (seo.headline !== undefined) {
    text(seo.headline, 'headline');
    if (seo.headline.length > L.headline) problems.push(`headline is ${seo.headline.length} characters (max ${L.headline})`);
  }
  if (seo.description !== undefined) {
    text(seo.description, 'description');
    if (seo.description.length < L.descriptionMin || seo.description.length > L.descriptionMax) problems.push(`description is ${seo.description.length} characters (${L.descriptionMin}-${L.descriptionMax})`);
  }
  if (seo.intro !== undefined) {
    text(seo.intro, 'intro');
    if (seo.intro.length > L.intro) problems.push(`intro is ${seo.intro.length} characters (max ${L.intro})`);
  }
  if (seo.steps !== undefined) {
    if (!Array.isArray(seo.steps) || seo.steps.length < L.stepsMin || seo.steps.length > L.stepsMax) problems.push(`steps must have ${L.stepsMin}-${L.stepsMax} items`);
    else seo.steps.forEach((step, i) => text(step, `steps[${i}]`));
  }
  if (seo.faq !== undefined) {
    if (!Array.isArray(seo.faq) || seo.faq.length > L.faq) problems.push(`faq must have at most ${L.faq} items`);
    else seo.faq.forEach((entry, i) => { text(entry?.q, `faq[${i}].q`); text(entry?.a, `faq[${i}].a`); });
  }
  return problems;
}

/** Trims `text` to at most `max` characters: at the last sentence end that is at least `min` long, else at a word boundary with an ellipsis. */
export function trimDescription(text, min = SEO_LIMITS.descriptionMin, max = SEO_LIMITS.descriptionMax) {
  if (text.length <= max) return text;
  const head = text.slice(0, max + 1);
  const sentenceEnd = Math.max(head.lastIndexOf('. '), head.lastIndexOf('! '), head.lastIndexOf('? '));
  if (sentenceEnd + 1 >= min && sentenceEnd + 1 <= max) return text.slice(0, sentenceEnd + 1);
  const cut = head.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > min ? cut.slice(0, space) : cut).replace(/[\s,;:.\-–—(]+$/, '')}…`;
}

/** Whether the tool talks to the network (declared `network.required` or the native-network capability). */
function usesNetwork(metadata) {
  return metadata.network?.required === true || (metadata.capabilities ?? []).some((capability) => capability.kind === 'platform' && capability.id === 'native-network');
}

/** The meta description for a tool with no hand-written one: the manifest description, padded with a factual tail if short, trimmed to the limit. */
export function deriveDescription(metadata) {
  let text = ensureSentence(metadata.description);
  if (text.length < SEO_LIMITS.descriptionMin) text += usesNetwork(metadata) ? ' Free, no sign-up.' : ' Free, no sign-up; runs locally in your browser.';
  if (text.length < SEO_LIMITS.descriptionMin) text += ' Open it in your browser.';
  return trimDescription(text);
}

export function deriveIntro(metadata) {
  const accepts = metadata.io?.accepts ?? [];
  const produces = metadata.io?.produces ?? [];
  const base = ensureSentence(metadata.description);
  const io = accepts.length && produces.length ? ` It takes ${noun(accepts)} as input and produces ${noun(produces)}.` : '';
  const intro = base + io;
  return intro.length <= SEO_LIMITS.intro ? intro : trimDescription(base, 100, SEO_LIMITS.intro - io.length) + io;
}

export function deriveSteps(metadata) {
  const accepts = metadata.io?.accepts ?? [];
  const produces = metadata.io?.produces ?? [];
  return [
    accepts.length ? `Paste or open your ${noun(accepts)} in the input.` : 'Enter your input in the tool.',
    'Adjust the options to suit your case.',
    produces.length ? `Copy or save the ${noun(produces)} result.` : 'Copy or save the result.',
  ];
}

function unavailableNotes(metadata) {
  return (metadata.capabilities ?? []).filter((c) => c.kind === 'platform' && c.web === 'unavailable').map((c) => c.note);
}

/** Up to `count` related ids: same category first, then shared keywords, then id; deterministic. */
export function relatedIds(tool, candidates, count = 6) {
  const own = new Set(tool.keywords.map((k) => k.toLowerCase()));
  return candidates
    .filter((other) => other.id !== tool.id)
    .map((other) => ({ id: other.id, same: other.category === tool.category ? 1 : 0, overlap: other.keywords.filter((k) => own.has(k.toLowerCase())).length }))
    .sort((a, b) => b.same - a.same || b.overlap - a.overlap || a.id.localeCompare(b.id))
    .slice(0, count)
    .map((entry) => entry.id);
}

/** Everything the generator writes, as strings, from the parsed manifests (exported for the drift spec). */
export function buildSeoData(manifests, seoCopies = new Map()) {
  const all = manifests.map((entry) => entry.metadata);
  for (const id of SEO_WEB_ALLOW_LIST) if (!all.some((m) => m.id === id)) throw new Error(`SEO_WEB_ALLOW_LIST names an unknown tool: ${id}`);
  const categories = Object.keys(CATEGORY_DESCRIPTIONS);
  for (const tool of all) if (!categories.includes(tool.category)) throw new Error(`${tool.id}: category "${tool.category}" has no SEO description`);
  const inScope = all.filter(isInScope).sort((a, b) => a.id.localeCompare(b.id));
  const desktopOnly = all.filter((m) => !isInScope(m)).sort((a, b) => a.id.localeCompare(b.id));
  for (const id of seoCopies.keys()) if (!inScope.some((m) => m.id === id)) throw new Error(`${id}: has a .seo.ts but is desktop-only (PD-208); desktop-only tools get no page of their own`);

  const pages = inScope.map((m) => {
    const seo = seoCopies.get(m.id);
    if (seo) {
      const problems = validateSeoCopy(seo);
      if (problems.length) throw new Error(`${m.id}.seo.ts: invalid copy: ${problems.join('; ')}`);
    }
    return {
      id: m.id,
      route: m.route,
      title: m.title,
      category: m.category,
      headline: seo?.headline ?? m.title,
      description: seo?.description ?? deriveDescription(m),
      intro: seo?.intro ?? deriveIntro(m),
      steps: seo?.steps ?? deriveSteps(m),
      faq: seo?.faq ?? [],
      keywords: m.keywords,
      related: relatedIds(m, inScope),
      desktopNotes: unavailableNotes(m),
      handWritten: seo !== undefined,
    };
  });
  const categoryData = categories.map((id) => ({ id, route: `/tools/category/${id}`, description: CATEGORY_DESCRIPTIONS[id], toolCount: inScope.filter((m) => m.category === id).length }));
  const desktopData = desktopOnly.map((m) => ({ id: m.id, title: m.title, description: m.description, category: m.category }));
  const counts = { total: all.length, web: inScope.length, desktopOnly: desktopOnly.length };
  return { pages, categories: categoryData, desktopOnly: desktopData, counts };
}

/** The canonical absolute URL of a site path (`/tools/json` -> `https://dudetools.top/tools/json/`), per SEO_CANONICAL_TRAILING_SLASH. */
export function canonicalUrl(sitePath) {
  const clean = sitePath === '/' ? '' : sitePath.replace(/\/+$/, '');
  return `${SEO_ORIGIN}${clean}${SEO_CANONICAL_TRAILING_SLASH || clean === '' ? '/' : ''}`;
}

export function buildSitemap(data) {
  const paths = ['/', '/tools', '/desktop', ...data.categories.map((c) => c.route), ...data.pages.map((p) => p.route)];
  const urls = paths.map((p) => `  <url><loc>${canonicalUrl(p)}</loc></url>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>\n`;
}

export function buildRobots() {
  return `User-agent: *\nAllow: /\n\nSitemap: ${SEO_ORIGIN}/sitemap.xml\n`;
}

const q = (s) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n')}'`;
function ts(value, indent = 0) {
  if (typeof value === 'string') return q(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    if (value.every((v) => typeof v === 'string') && JSON.stringify(value).length < 100) return `[${value.map(q).join(', ')}]`;
    const pad = ' '.repeat(indent + 2);
    return value.length ? `[\n${value.map((v) => `${pad}${ts(v, indent + 2)},`).join('\n')}\n${' '.repeat(indent)}]` : '[]';
  }
  const pad = ' '.repeat(indent + 2);
  return `{\n${Object.entries(value).map(([k, v]) => `${pad}${k}: ${ts(v, indent + 2)},`).join('\n')}\n${' '.repeat(indent)}}`;
}

/** The small scope module the browser bundle may import (the pages module is large and server-only). */
export function buildScopeModule(data) {
  const categories = data.categories.map(({ id, ...rest }) => `  { id: ${q(id)}, label: CATEGORY_METADATA[${q(id)}].label, ${Object.entries(rest).map(([k, v]) => `${k}: ${ts(v)}`).join(', ')} },`);
  return [
    '// AUTO-GENERATED by scripts/generate-seo.mjs — generated, do not edit. Small on purpose: the browser app imports it (the pages module is server-only).',
    "import { CATEGORY_METADATA } from '@dude-devtools/shared-types/shared/models/tool-category.model';",
    "import type { SeoCategoryData, SeoToolCounts } from './seo-page.model';",
    '',
    `export const SEO_ORIGIN = ${q(SEO_ORIGIN)};`,
    '/** Canonical URLs end with a slash: GitHub Pages answers `/tools/json/` directly and 301-redirects `/tools/json`. */',
    `export const SEO_CANONICAL_TRAILING_SLASH = ${SEO_CANONICAL_TRAILING_SLASH};`,
    '/** Tools with a `web: \'unavailable\'` capability that still get a page because most of the tool works in a browser (PD-208). */',
    `export const SEO_WEB_ALLOW_LIST: readonly string[] = ${ts(SEO_WEB_ALLOW_LIST)};`,
    '',
    `export const SEO_TOOL_COUNTS: SeoToolCounts = ${ts(data.counts)};`,
    '',
    'export const SEO_CATEGORIES: readonly SeoCategoryData[] = [',
    ...categories,
    '];',
    '',
  ].join('\n');
}

export function buildPagesModule(data) {
  return [
    '// AUTO-GENERATED by scripts/generate-seo.mjs — generated, do not edit. Change a tool\'s copy in its <id>.seo.ts, then run `npm run generate:registry`.',
    '// Portable on purpose: no Angular import, so the server-only prerender bundle stays small.',
    "import type { SeoDesktopToolData, SeoToolPageData } from './seo-page.model';",
    '',
    "export { SEO_CANONICAL_TRAILING_SLASH, SEO_CATEGORIES, SEO_ORIGIN, SEO_TOOL_COUNTS, SEO_WEB_ALLOW_LIST } from './seo-scope.generated';",
    '',
    'export const SEO_DESKTOP_ONLY_TOOLS: readonly SeoDesktopToolData[] = [',
    ...data.desktopOnly.map((tool) => `  ${ts(tool, 2)},`),
    '];',
    '',
    'export const SEO_TOOL_PAGES: readonly SeoToolPageData[] = [',
    ...data.pages.map((page) => `  ${ts(page, 2)},`),
    '];',
    '',
  ].join('\n');
}

function write(file, content, label) {
  const previous = existsSync(file) ? readFileSync(file, 'utf8').replace(/\r\n/g, '\n') : null;
  if (previous !== content) writeFileSync(file, content, 'utf8');
  return `${label}${previous === content ? ' (up to date)' : ' (regenerated)'}`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  const manifests = readManifests();
  const data = buildSeoData(manifests, readSeoCopies(manifests));
  const written = [
    write(SCOPE_PATH, buildScopeModule(data), 'seo-scope.generated.ts'),
    write(PAGES_PATH, buildPagesModule(data), 'seo-pages.generated.ts'),
    write(SITEMAP_PATH, buildSitemap(data), 'sitemap.xml'),
    write(ROBOTS_PATH, buildRobots(), 'robots.txt'),
  ];
  const hand = data.pages.filter((p) => p.handWritten).length;
  console.log(`SEO: ${data.counts.web} of ${data.counts.total} tools in scope (${hand} hand-written, ${data.counts.web - hand} derived), ${data.counts.desktopOnly} desktop-only; ${written.join(', ')}.`);
}
