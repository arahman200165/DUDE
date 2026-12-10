import type { ToolMetadata } from '@dude-devtools/domain/shared/models/tool-metadata.model';
import { SEO_HEAD_DATA_KEY } from './seo-head';
import { SEO_CATEGORY_DATA_KEY, SEO_TOOL_DATA_KEY, SEO_TOOLS_DATA_KEY } from './seo.routes';
import { SEO_TOOL_PAGES } from './seo-pages.generated';
import type { SeoToolPageData } from './seo-page.model';
import { SEO_CATEGORIES } from './seo-scope.generated';
import { buildSeoRoutes, defaultSeoSiteData } from './seo-site.routes';

const page = (id: string, category: SeoToolPageData['category'] = 'data'): SeoToolPageData => ({
  id,
  route: `/tools/${id}`,
  title: id.toUpperCase(),
  category,
  headline: `${id.toUpperCase()} online`,
  description: `The ${id} tool, running locally in your browser. Free, offline and private.`,
  intro: `About ${id}.`,
  steps: ['Paste', 'Read'],
  faq: [],
  keywords: [id],
  related: [],
  desktopNotes: [],
  handWritten: false,
});

describe('buildSeoRoutes', () => {
  const pages = [page('a'), page('b', 'text')];
  const landingTools = [] as readonly ToolMetadata[];
  const routes = buildSeoRoutes({ landingTools, pages, categories: SEO_CATEGORIES });

  it('lists the landing, browse, 8 category, desktop and one tool route per page, in that order', () => {
    expect(routes.map((r) => r.path)).toEqual([
      '',
      'tools',
      ...SEO_CATEGORIES.map((c) => `tools/category/${c.id}`),
      'desktop',
      'tools/a',
      'tools/b',
    ]);
    expect(SEO_CATEGORIES).toHaveLength(8);
  });

  it('gives every route SEO head data', () => {
    for (const route of routes) expect(route.data?.[SEO_HEAD_DATA_KEY], String(route.path)).toBeTruthy();
  });

  it('carries the landing tools, the tool page and the category id as route data', () => {
    expect(routes[0].data?.[SEO_TOOLS_DATA_KEY]).toBe(landingTools);
    const toolRoute = routes.find((r) => r.path === 'tools/b');
    expect(toolRoute?.data?.[SEO_TOOL_DATA_KEY]).toBe(pages[1]);
    const categoryRoute = routes.find((r) => r.path === 'tools/category/text');
    expect(categoryRoute?.data?.[SEO_CATEGORY_DATA_KEY]).toBe('text');
  });

  it('builds the category head from only that category\'s pages', () => {
    const head = routes.find((r) => r.path === 'tools/category/text')?.data?.[SEO_HEAD_DATA_KEY] as { path: string; jsonLd: unknown };
    expect(head.path).toBe('/tools/category/text');
    const json = JSON.stringify(head.jsonLd);
    expect(json).toContain('"B"');
    expect(json).not.toContain('"A"');
  });
});

describe('defaultSeoSiteData', () => {
  it('yields one unique route per public page plus the fixed pages', () => {
    const paths = buildSeoRoutes(defaultSeoSiteData([])).map((r) => r.path);
    expect(paths).toHaveLength(1 + 1 + 8 + 1 + SEO_TOOL_PAGES.length);
    expect(new Set(paths).size).toBe(paths.length);
  });
});
