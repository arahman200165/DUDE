/// <reference types="node" />
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { TOOL_METADATA } from '@dude-devtools/tool-registry';
import type { ToolMetadata } from '@dude-devtools/domain/shared/models/tool-metadata.model';
import { TOOL_CATEGORIES } from '@dude-devtools/shared-types/shared/models/tool-category.model';
import { SEO_CATEGORIES, SEO_DESKTOP_ONLY_TOOLS, SEO_TOOL_COUNTS, SEO_TOOL_PAGES, SEO_WEB_ALLOW_LIST } from './seo-pages.generated';

// Drift and rule checks for scripts/generate-seo.mjs (PD-208, PD-209): the generated page data, sitemap.xml and robots.txt.
const root = process.cwd();
interface Generator {
  isInScope(metadata: ToolMetadata): boolean;
  validateSeoCopy(seo: object): string[];
  trimDescription(text: string): string;
  deriveDescription(metadata: ToolMetadata): string;
  deriveSteps(metadata: ToolMetadata): string[];
  buildSitemap(data: { categories: unknown; pages: unknown }): string;
  buildRobots(): string;
  canonicalUrl(sitePath: string): string;
}
let generator: Generator;
beforeAll(async () => {
  generator = (await import(pathToFileURL(path.join(root, 'scripts/generate-seo.mjs')).href)) as Generator;
});

const tool = (overrides: Partial<ToolMetadata> & { id: string }): ToolMetadata => ({
  title: overrides.id,
  description: 'A tool.',
  category: 'data',
  keywords: [overrides.id],
  route: `/tools/${overrides.id}`,
  io: { accepts: ['text'], produces: ['text'] },
  ...overrides,
});
const unavailable = { kind: 'platform', id: 'native-fs', web: 'unavailable', note: 'reads native files' } as const;

describe('the PD-208 scope rule', () => {
  it('excludes a tool with a web-unavailable capability and keeps a fallback one', () => {
    expect(generator.isInScope(tool({ id: 'plain' }))).toBe(true);
    expect(generator.isInScope(tool({ id: 'desk', capabilities: [unavailable] }))).toBe(false);
    expect(generator.isInScope(tool({ id: 'enhanced', capabilities: [{ ...unavailable, web: 'fallback' }] }))).toBe(true);
  });

  it('keeps an allow-listed tool although it declares an unavailable capability', () => {
    expect(generator.isInScope(tool({ id: 'regex', capabilities: [unavailable] }))).toBe(true);
    const regex = SEO_TOOL_PAGES.find((page) => page.id === 'regex');
    expect(regex?.desktopNotes.length).toBeGreaterThan(0);
  });

  it('splits the real registry into pages and the desktop-only list with consistent counts', () => {
    expect(SEO_TOOL_COUNTS).toEqual({ total: TOOL_METADATA.length, web: SEO_TOOL_PAGES.length, desktopOnly: SEO_DESKTOP_ONLY_TOOLS.length });
    expect(SEO_TOOL_COUNTS.web + SEO_TOOL_COUNTS.desktopOnly).toBe(SEO_TOOL_COUNTS.total);
    const pageIds = new Set(SEO_TOOL_PAGES.map((page) => page.id));
    for (const id of SEO_WEB_ALLOW_LIST) expect(pageIds.has(id), id).toBe(true);
    for (const meta of TOOL_METADATA) {
      const unavailableWeb = (meta.capabilities ?? []).some((c) => c.kind === 'platform' && c.web === 'unavailable');
      const expected = !unavailableWeb || SEO_WEB_ALLOW_LIST.includes(meta.id);
      expect(pageIds.has(meta.id), meta.id).toBe(expected);
    }
    expect(SEO_DESKTOP_ONLY_TOOLS.some((t) => pageIds.has(t.id))).toBe(false);
  });
});

describe('page copy', () => {
  it('derives a description of 50-160 characters, padded with a factual tail and trimmed at a word boundary', () => {
    const short = generator.deriveDescription(tool({ id: 'short', description: 'Formats things' }));
    expect(short.length).toBeGreaterThanOrEqual(50);
    expect(short).toContain('Free, no sign-up');
    const withNetwork = generator.deriveDescription(tool({ id: 'net', description: 'Looks up hosts', network: { required: true } }));
    expect(withNetwork).not.toContain('locally');
    const long = generator.deriveDescription(tool({ id: 'long', description: `${'word '.repeat(60)}end` }));
    expect(long.length).toBeLessThanOrEqual(160);
    expect(long.length).toBeGreaterThanOrEqual(50);
    expect(long).toMatch(/…$/);
  });

  it('derives three steps from the io types', () => {
    expect(generator.deriveSteps(tool({ id: 'x', io: { accepts: ['json', 'text'], produces: ['file'] } }))).toEqual([
      'Paste or open your JSON or text in the input.',
      'Adjust the options to suit your case.',
      'Copy or save the files result.',
    ]);
  });

  it('validates hand-written copy against the length bounds', () => {
    const ok = { headline: 'A headline', description: 'd'.repeat(80), intro: 'An intro.', steps: ['One.', 'Two.'], faq: [{ q: 'Q?', a: 'A.' }] };
    expect(generator.validateSeoCopy(ok)).toEqual([]);
    expect(generator.validateSeoCopy({ ...ok, headline: 'h'.repeat(71) })).toHaveLength(1);
    expect(generator.validateSeoCopy({ ...ok, description: 'short' })).toHaveLength(1);
    expect(generator.validateSeoCopy({ ...ok, description: 'd'.repeat(161) })).toHaveLength(1);
    expect(generator.validateSeoCopy({ ...ok, intro: 'i'.repeat(401) })).toHaveLength(1);
    expect(generator.validateSeoCopy({ ...ok, steps: ['One.'] })).toHaveLength(1);
    expect(generator.validateSeoCopy({ ...ok, steps: Array.from({ length: 7 }, () => 'Step.') })).toHaveLength(1);
    expect(generator.validateSeoCopy({ ...ok, faq: Array.from({ length: 7 }, () => ({ q: 'Q?', a: 'A.' })) })).toHaveLength(1);
    expect(generator.validateSeoCopy({ ...ok, extra: 'x' })).toHaveLength(1);
  });

  it('keeps every generated page, hand-written or derived, within the bounds', () => {
    expect(SEO_TOOL_PAGES.some((page) => page.handWritten)).toBe(true);
    for (const page of SEO_TOOL_PAGES) {
      expect(page.headline.length, page.id).toBeLessThanOrEqual(70);
      expect(page.description.length, `${page.id} description`).toBeGreaterThanOrEqual(50);
      expect(page.description.length, `${page.id} description`).toBeLessThanOrEqual(160);
      expect(page.intro.length, page.id).toBeLessThanOrEqual(400);
      expect(page.steps.length, page.id).toBeGreaterThanOrEqual(2);
      expect(page.steps.length, page.id).toBeLessThanOrEqual(6);
      expect(page.faq.length, page.id).toBeLessThanOrEqual(6);
      if (!page.handWritten) expect(page.faq, page.id).toEqual([]);
    }
  });

  it('marks a page hand-written exactly where the tool has a <id>.seo.ts, and keeps that copy out of the browser bundle', () => {
    const toolsDir = path.join(root, 'packages/tool-registry/src/tools');
    for (const page of SEO_TOOL_PAGES) {
      const meta = TOOL_METADATA.find((m) => m.id === page.id)!;
      expect(page.handWritten, page.id).toBe(existsSync(path.join(toolsDir, page.id, `${page.id}.seo.ts`)));
      expect(page.route).toBe(meta.route);
      expect('seo' in meta, `${page.id}: copy belongs in <id>.seo.ts, not the manifest`).toBe(false);
    }
    expect(readFileSync(path.join(root, 'packages/tool-registry/src/index.ts'), 'utf8')).not.toContain('.seo');
  });
});

describe('related tools', () => {
  it('lists up to six existing, distinct in-scope tools and never the page itself', () => {
    const ids = new Set(SEO_TOOL_PAGES.map((page) => page.id));
    for (const page of SEO_TOOL_PAGES) {
      expect(page.related.length, page.id).toBeLessThanOrEqual(6);
      expect(page.related.length, page.id).toBeGreaterThan(0);
      expect(new Set(page.related).size, page.id).toBe(page.related.length);
      expect(page.related.includes(page.id), page.id).toBe(false);
      for (const id of page.related) expect(ids.has(id), `${page.id} -> ${id}`).toBe(true);
    }
  });
});

describe('categories', () => {
  it('covers exactly the closed ToolCategory set, with in-scope counts that add up', () => {
    expect(SEO_CATEGORIES.map((c) => c.id)).toEqual([...TOOL_CATEGORIES]);
    expect(SEO_CATEGORIES.reduce((sum, c) => sum + c.toolCount, 0)).toBe(SEO_TOOL_PAGES.length);
    for (const category of SEO_CATEGORIES) {
      expect(category.route).toBe(`/tools/category/${category.id}`);
      expect(category.description.length).toBeGreaterThan(20);
      expect(category.toolCount).toBe(SEO_TOOL_PAGES.filter((p) => p.category === category.id).length);
    }
  });
});

describe('sitemap.xml and robots.txt', () => {
  const sitemap = readFileSync(path.join(root, 'apps/web/public/sitemap.xml'), 'utf8').replace(/\r\n/g, '\n');
  const locs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]);

  it('lists the landing page, /tools, /desktop, the eight categories and every in-scope tool, once each', () => {
    expect(locs).toHaveLength(1 + 1 + 1 + 8 + SEO_TOOL_PAGES.length);
    expect(new Set(locs).size).toBe(locs.length);
    expect(new Set(SEO_TOOL_PAGES.map((page) => page.route)).size).toBe(SEO_TOOL_PAGES.length);
    expect(locs.slice(0, 3)).toEqual(['https://dudetools.top/', 'https://dudetools.top/tools/', 'https://dudetools.top/desktop/']);
    for (const page of SEO_TOOL_PAGES) expect(locs).toContain(`https://dudetools.top${page.route}/`);
    for (const url of locs) expect(url.endsWith('/'), url).toBe(true);
    expect(sitemap).not.toContain('<lastmod>');
  });

  it('equals a fresh build from the generated data (run npm run generate:registry after a manifest change)', () => {
    expect(sitemap).toBe(generator.buildSitemap({ categories: SEO_CATEGORIES, pages: SEO_TOOL_PAGES }));
    const robots = readFileSync(path.join(root, 'apps/web/public/robots.txt'), 'utf8').replace(/\r\n/g, '\n');
    expect(robots).toBe(generator.buildRobots());
    expect(robots).toContain('User-agent: *\nAllow: /\n');
    expect(robots).toContain('Sitemap: https://dudetools.top/sitemap.xml');
  });
});
