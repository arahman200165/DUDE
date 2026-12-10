import { Injectable, inject } from '@angular/core';
import { ActivatedRouteSnapshot, RouterStateSnapshot, TitleStrategy } from '@angular/router';
import { SEO_HEAD_DATA_KEY, type SeoHeadData } from './seo-head';
import { SeoHeadService } from './seo-head.service';

/** The route's head data: the deepest activated route that declares it. */
export function routeHeadData(snapshot: RouterStateSnapshot): SeoHeadData | null {
  let found: SeoHeadData | null = null;
  for (let route: ActivatedRouteSnapshot | null = snapshot.root; route; route = route.firstChild) {
    const data = route.data[SEO_HEAD_DATA_KEY] as SeoHeadData | undefined;
    if (data) found = data;
  }
  return found;
}

/**
 * Replaces Angular's title-only strategy with the full head (D2): a route that carries `SeoHeadData` as route data gets its title, description,
 * canonical, Open Graph, Twitter tags and JSON-LD written by `SeoHeadService`. This is the server-safe base the prerender app uses (its routes all
 * carry the data); the browser app extends it with `AppTitleStrategy`, which derives the head of every route from the registry.
 */
@Injectable({ providedIn: 'root' })
export class SeoTitleStrategy extends TitleStrategy {
  protected readonly seoHead = inject(SeoHeadService);

  override updateTitle(snapshot: RouterStateSnapshot): void {
    const head = this.resolveHead(snapshot);
    if (head) this.seoHead.apply(head);
  }

  /** The head to apply for a navigation, or null to leave the document untouched. */
  protected resolveHead(snapshot: RouterStateSnapshot): SeoHeadData | null {
    return routeHeadData(snapshot);
  }
}
