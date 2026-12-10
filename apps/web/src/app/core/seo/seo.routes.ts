import type { ToolMetadata } from '@dude-devtools/domain/shared/models/tool-metadata.model';

/**
 * The light half of the SEO route table. The landing page imports these keys and `selectSeoTools`, and the browser app lazy-loads the landing
 * page, so this file must stay free of the page components and of the large generated page data. The route table itself is `seo-site.routes.ts`
 * (server-only).
 */

/** Route data key carrying a tool page's `SeoToolPageData` to `SeoToolPage`. */
export const SEO_TOOL_DATA_KEY = 'tool';
/** Route data key carrying the tool list to `LandingPage`. */
export const SEO_TOOLS_DATA_KEY = 'tools';
/** Route data key carrying a category id to `SeoCategoryPage`. */
export const SEO_CATEGORY_DATA_KEY = 'category';

/** How many popular tools the landing page lists. */
export const SEO_SPIKE_TOOL_COUNT = 3;

/**
 * The registry's most-used tools, i.e. those that declare a `pwaShortcut`, in ascending `order`. Generic by design: core never names a tool id.
 */
export function selectSeoTools(tools: readonly ToolMetadata[], count = SEO_SPIKE_TOOL_COUNT): readonly ToolMetadata[] {
  return tools
    .filter((tool): tool is ToolMetadata & { pwaShortcut: { order: number } } => tool.pwaShortcut !== undefined)
    .sort((a, b) => a.pwaShortcut.order - b.pwaShortcut.order)
    .slice(0, count);
}
