import type { Routes } from '@angular/router';
import type { ToolMetadata } from '@dude-devtools/domain/shared/models/tool-metadata.model';
import { SeoLandingPage } from './seo-landing-page';
import { SeoToolPage } from './seo-tool-page';

/** Route data key carrying the tool's portable metadata to `SeoToolPage`. */
export const SEO_TOOL_DATA_KEY = 'tool';
/** Route data key carrying the tool list to `SeoLandingPage`. */
export const SEO_TOOLS_DATA_KEY = 'tools';

/** How many tools the D1 spike prerenders; the full set arrives with the real SEO pages (D4). */
export const SEO_SPIKE_TOOL_COUNT = 3;

/**
 * The tools the spike prerenders: the registry's most-used tools, i.e. those that declare a `pwaShortcut`,
 * in ascending `order`. Generic by design: core never names a tool id.
 */
export function selectSeoTools(tools: readonly ToolMetadata[], count = SEO_SPIKE_TOOL_COUNT): readonly ToolMetadata[] {
  return tools
    .filter((tool): tool is ToolMetadata & { pwaShortcut: { order: number } } => tool.pwaShortcut !== undefined)
    .sort((a, b) => a.pwaShortcut.order - b.pwaShortcut.order)
    .slice(0, count);
}

/**
 * The route table of the server-only SEO app: a landing page plus one static page per selected tool.
 * It never includes `ShellLayout`, the Deck or a tool component, and only the registry's portable
 * metadata (no `ToolDefinition`, hence no tool bindings or lazy UI chunks) is imported.
 */
export function buildSeoRoutes(tools: readonly ToolMetadata[]): Routes {
  return [
    { path: '', pathMatch: 'full', component: SeoLandingPage, data: { [SEO_TOOLS_DATA_KEY]: tools } },
    ...tools.map((tool) => ({
      path: tool.route.replace(/^\//, ''),
      component: SeoToolPage,
      data: { [SEO_TOOL_DATA_KEY]: tool },
    })),
  ];
}
