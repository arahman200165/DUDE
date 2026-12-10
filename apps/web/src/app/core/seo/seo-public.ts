import { TOOL_METADATA } from '@dude-devtools/tool-registry';
import type { ToolMetadata } from '@dude-devtools/domain/shared/models/tool-metadata.model';
import type { ToolCategory } from '@dude-devtools/shared-types/shared/models/tool-category.model';
import { SEO_WEB_ALLOW_LIST } from './seo-scope.generated';

/**
 * Which tools the public website covers (PD-208), computed from the registry's portable metadata so the browser app and the server-only
 * prerender app agree without the large generated page data. Mirrors `isInScope` in `scripts/generate-seo.mjs`.
 */

/** A tool the public website has a page for: it works in the web build, or it is on the generator's allow-list. */
export function isPublicTool(tool: ToolMetadata): boolean {
  const webUnavailable = (tool.capabilities ?? []).some((capability) => capability.kind === 'platform' && capability.web === 'unavailable');
  return !webUnavailable || SEO_WEB_ALLOW_LIST.includes(tool.id);
}

const byTitle = (a: ToolMetadata, b: ToolMetadata): number => a.title.localeCompare(b.title, 'en');

/** The web-capable tools of one category, by title. */
export function publicToolsInCategory(category: ToolCategory, tools: readonly ToolMetadata[] = TOOL_METADATA): readonly ToolMetadata[] {
  return tools.filter((tool) => tool.category === category && isPublicTool(tool)).sort(byTitle);
}

/** The desktop-only tools (no page of their own; listed on `/desktop`), by title. */
export function desktopOnlyTools(tools: readonly ToolMetadata[] = TOOL_METADATA): readonly ToolMetadata[] {
  return tools.filter((tool) => !isPublicTool(tool)).sort(byTitle);
}
