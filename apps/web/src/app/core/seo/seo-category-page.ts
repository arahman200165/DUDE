import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import type { ToolCategory } from '@dude-devtools/shared-types/shared/models/tool-category.model';
import { SEO_CATEGORIES } from './seo-scope.generated';
import type { SeoCategoryData } from './seo-page.model';
import { SeoBreadcrumbs, type SeoCrumb } from './seo-breadcrumbs';
import { SEO_CATEGORY_DATA_KEY } from './seo.routes';
import { publicToolsInCategory } from './seo-public';

/** Route parameter of the browser app's `tools/category/:category` route. */
export const SEO_CATEGORY_PARAM = 'category';

const pageHref = (route: string): string => `${route.replace(/\/+$/, '')}/`;

/**
 * The public browse page of one category (PD-208): its description, every web-capable tool in it and links to the other categories. Rendered
 * by both the prerender app (category id as route data) and the browser app (`tools/category/:category`, outside `ShellLayout`), so a crawler
 * that runs JavaScript sees the same page. Portable: the registry's metadata and the small scope module only.
 */
@Component({
  selector: 'app-seo-category-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [SeoBreadcrumbs],
  template: `
    <main class="mx-auto max-w-3xl p-6 text-text">
      <app-seo-breadcrumbs [crumbs]="crumbs" />
      <h1 class="mt-4 text-2xl font-semibold">{{ category.label }} tools</h1>
      <p class="mt-3 text-text-muted">{{ category.description }}</p>
      <p class="mt-3 text-ui-sm text-text-muted">{{ tools.length }} tools. Each one runs locally in your browser and works offline once loaded.</p>
      <ul class="mt-4 flex flex-col gap-2">
        @for (tool of tools; track tool.id) {
          <li>
            <a class="text-accent underline" [href]="href(tool.route)">{{ tool.title }}</a>
            <span class="text-text-muted"> &mdash; {{ tool.description }}</span>
          </li>
        }
      </ul>
      <h2 class="mt-6 text-lg font-semibold">Other categories</h2>
      <ul class="mt-2 flex flex-wrap gap-3">
        @for (other of others; track other.id) {
          <li><a class="text-accent underline" [href]="href(other.route)">{{ other.label }}</a></li>
        }
      </ul>
      <p class="mt-6 text-ui-sm text-text-muted">
        <a class="text-accent underline" href="/tools/">Browse all tools</a> or <a class="text-accent underline" href="/app">open DUDE-DevTools</a>.
      </p>
      <noscript><p class="mt-3 text-text-muted">The tools need JavaScript to run in your browser.</p></noscript>
    </main>
  `,
})
export class SeoCategoryPage {
  private readonly route = inject(ActivatedRoute).snapshot;
  protected readonly category: SeoCategoryData = categoryFor(
    (this.route.data[SEO_CATEGORY_DATA_KEY] as ToolCategory | undefined) ?? (this.route.paramMap.get(SEO_CATEGORY_PARAM) as ToolCategory | null),
  );
  protected readonly tools = publicToolsInCategory(this.category.id);
  protected readonly others = SEO_CATEGORIES.filter((entry) => entry.id !== this.category.id);
  protected readonly href = pageHref;
  protected readonly crumbs: readonly SeoCrumb[] = [{ name: 'Home', href: '/' }, { name: 'Tools', href: '/tools/' }, { name: `${this.category.label} tools` }];
}

/** The category's data; an unknown id (the route guard normally rejects it first) falls back to the first category rather than throwing. */
export function categoryFor(id: ToolCategory | null): SeoCategoryData {
  return SEO_CATEGORIES.find((entry) => entry.id === id) ?? SEO_CATEGORIES[0];
}
