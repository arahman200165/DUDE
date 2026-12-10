import { CATEGORY_METADATA, type ToolCategory } from '@dude-devtools/shared-types/shared/models/tool-category.model';
import { SEO_CATEGORIES, SEO_TOOL_PAGES } from './seo-pages.generated';
import type { SeoCategoryData, SeoToolPageData } from './seo-page.model';

/** Lookups over the generated page data for the server-rendered pages (server-only: the generated module is large). */

const pagesById: ReadonlyMap<string, SeoToolPageData> = new Map(SEO_TOOL_PAGES.map((page) => [page.id, page]));

export function pageById(id: string): SeoToolPageData | undefined {
  return pagesById.get(id);
}

/** The related tools of a page that have a page of their own, in the generator's order. */
export function relatedPages(page: SeoToolPageData): readonly SeoToolPageData[] {
  return page.related.map((id) => pagesById.get(id)).filter((related): related is SeoToolPageData => related !== undefined);
}

export function pagesInCategory(category: ToolCategory): readonly SeoToolPageData[] {
  return SEO_TOOL_PAGES.filter((page) => page.category === category);
}

export function categoryById(id: ToolCategory): SeoCategoryData {
  const category = SEO_CATEGORIES.find((entry) => entry.id === id);
  if (!category) throw new Error(`Unknown SEO category: ${id}`);
  return category;
}

export const categoryLabel = (id: ToolCategory): string => CATEGORY_METADATA[id].label;

/** The href of a prerendered page: absolute from the site root, with the trailing slash GitHub Pages serves (`/tools/json/`). */
export function pageHref(route: string): string {
  return `${route.replace(/\/+$/, '')}/`;
}
