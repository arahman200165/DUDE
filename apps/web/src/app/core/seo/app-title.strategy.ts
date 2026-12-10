import { DOCUMENT } from '@angular/common';
import { Injectable, inject } from '@angular/core';
import type { RouterStateSnapshot } from '@angular/router';
import { TOOL_METADATA } from '@dude-devtools/tool-registry';
import type { ToolMetadata } from '@dude-devtools/domain/shared/models/tool-metadata.model';
import { PlatformService } from '../platform/platform.service';
import { SEO_CATEGORIES } from './seo-scope.generated';
import { browseHead, categoryHead, desktopHead, landingHead, pageTitle, privateHead, seoUrl, toolHead, type SeoHeadData } from './seo-head';
import { isPublicTool, publicToolsInCategory } from './seo-public';
import { SeoTitleStrategy, routeHeadData } from './seo-title.strategy';

function sectionTitle(segment: string | undefined): string {
  if (segment === undefined || segment === 'app') return 'Deck';
  const words = decodeURIComponent(segment).replace(/-/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * The browser app's head strategy (D2). Every client navigation sets the title, description, canonical and Open Graph tags from data already in the
 * bundle (`TOOL_METADATA`, never the large page copy): `/` and the public pages (`/tools`, `/tools/category/<id>`, `/desktop`, `/tools/<id>` of a web-capable tool) are indexable;
 * every other route (the Deck, Settings, ...) is `noindex` with no canonical. Desktop and the Hub web build are never public (always `noindex`).
 * A cold load of a prerendered page already carries its own head (the prerender wrote it), so a head whose canonical is already in the document is left alone.
 */
@Injectable({ providedIn: 'root' })
export class AppTitleStrategy extends SeoTitleStrategy {
  private readonly document = inject(DOCUMENT);
  private readonly platform = inject(PlatformService);
  private toolsByRoute: ReadonlyMap<string, ToolMetadata> | null = null;

  protected override resolveHead(snapshot: RouterStateSnapshot): SeoHeadData | null {
    const head = routeHeadData(snapshot) ?? this.deriveHead(snapshot.url);
    if (this.platform.hostKind !== 'web-standalone') return { title: head.title, description: head.description, path: null };
    if (head.path !== null && this.canonicalInDocument() === seoUrl(head.path)) return null;
    return head;
  }

  private canonicalInDocument(): string | null {
    return this.document.head.querySelector('link[rel="canonical"]')?.getAttribute('href') ?? null;
  }

  private deriveHead(url: string): SeoHeadData {
    const path = url.split(/[?#]/)[0].replace(/\/+$/, '');
    const segments = path.split('/').filter(Boolean);
    if (segments.length === 0) return landingHead();
    if (path === '/desktop') return desktopHead();
    if (path === '/tools') return browseHead(SEO_CATEGORIES);
    const category = SEO_CATEGORIES.find((entry) => entry.route === path);
    if (category) return categoryHead(category, publicToolsInCategory(category.id));
    const tool = this.tools().get(path);
    if (tool) return isPublicTool(tool) ? toolHead(tool) : { title: pageTitle(tool.title), description: tool.description, path: null };
    return privateHead(sectionTitle(segments[0]));
  }

  private tools(): ReadonlyMap<string, ToolMetadata> {
    return (this.toolsByRoute ??= new Map(TOOL_METADATA.map((tool) => [tool.route, tool])));
  }
}
