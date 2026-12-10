import type { Route, Routes } from '@angular/router';
import type { ToolMetadata } from '@dude-devtools/domain/shared/models/tool-metadata.model';
import { SEO_CATEGORIES, SEO_TOOL_PAGES } from './seo-pages.generated';
import type { SeoCategoryData, SeoToolPageData } from './seo-page.model';
import { SEO_HEAD_DATA_KEY, browseHead, categoryHead, desktopHead, landingHead, toolHead } from './seo-head';
import { DesktopPage } from './desktop-page';
import { LandingPage } from './landing-page';
import { SeoBrowsePage } from './seo-browse-page';
import { SeoCategoryPage } from './seo-category-page';
import { SEO_CATEGORY_DATA_KEY, SEO_TOOLS_DATA_KEY, SEO_TOOL_DATA_KEY } from './seo.routes';
import { SeoToolPage } from './seo-tool-page';

const sitePath = (route: string): string => route.replace(/^\//, '');

export interface SeoSiteData {
  /** The tools the landing page lists. */
  readonly landingTools: readonly ToolMetadata[];
  readonly pages: readonly SeoToolPageData[];
  readonly categories: readonly SeoCategoryData[];
}

/**
 * The route table of the server-only SEO app, i.e. exactly the public set that is prerendered (PD-207, PD-208): the landing page, `/tools`, one page per
 * category, `/desktop` and one page per web-capable tool. It never includes `ShellLayout`, the Deck or a tool component. Every route carries its
 * `SeoHeadData` as route data; `SeoTitleStrategy` writes it into the head.
 */
export function buildSeoRoutes(data: SeoSiteData): Routes {
  const toolRoutes: Route[] = data.pages.map((page) => ({
    path: sitePath(page.route),
    component: SeoToolPage,
    data: { [SEO_TOOL_DATA_KEY]: page, [SEO_HEAD_DATA_KEY]: toolHead(page) },
  }));
  const categoryRoutes: Route[] = data.categories.map((category) => ({
    path: sitePath(category.route),
    component: SeoCategoryPage,
    data: {
      [SEO_CATEGORY_DATA_KEY]: category.id,
      [SEO_HEAD_DATA_KEY]: categoryHead(category, data.pages.filter((page) => page.category === category.id)),
    },
  }));
  return [
    { path: '', pathMatch: 'full', component: LandingPage, data: { [SEO_TOOLS_DATA_KEY]: data.landingTools, [SEO_HEAD_DATA_KEY]: landingHead() } },
    { path: 'tools', pathMatch: 'full', component: SeoBrowsePage, data: { [SEO_HEAD_DATA_KEY]: browseHead(data.categories) } },
    ...categoryRoutes,
    { path: 'desktop', pathMatch: 'full', component: DesktopPage, data: { [SEO_HEAD_DATA_KEY]: desktopHead() } },
    ...toolRoutes,
  ];
}

export function defaultSeoSiteData(landingTools: readonly ToolMetadata[]): SeoSiteData {
  return { landingTools, pages: SEO_TOOL_PAGES, categories: SEO_CATEGORIES };
}
