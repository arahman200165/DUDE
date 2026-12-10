import { ChangeDetectionStrategy, Component } from '@angular/core';
import { SEO_CATEGORIES, SEO_TOOL_COUNTS } from './seo-pages.generated';
import { SeoBreadcrumbs, type SeoCrumb } from './seo-breadcrumbs';
import { categoryLabel, pageHref, pagesInCategory } from './seo-site';

/** Prerendered `/tools` (server only): every web-capable tool grouped by category, with counts. */
@Component({
  selector: 'app-seo-browse-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [SeoBreadcrumbs],
  template: `
    <main class="mx-auto max-w-3xl p-6 text-text">
      <app-seo-breadcrumbs [crumbs]="crumbs" />
      <h1 class="mt-4 text-2xl font-semibold">All developer tools</h1>
      <p class="mt-3 text-text-muted">
        {{ counts.web }} tools for data, text, encoding, security, dates, the web and everyday development. They run locally in your browser, your data is
        never uploaded, and they work offline once loaded. Need system, network or file tools?
        <a class="text-accent underline" href="/desktop/">The Windows app</a> adds {{ counts.desktopOnly }} more.
      </p>
      @for (group of groups; track group.id) {
        <h2 class="mt-6 text-lg font-semibold">
          <a class="text-accent underline" [href]="href(group.route)">{{ group.label }}</a>
          <span class="text-ui-sm font-normal text-text-muted"> ({{ group.tools.length }})</span>
        </h2>
        <ul class="mt-2 flex flex-col gap-1">
          @for (tool of group.tools; track tool.id) {
            <li>
              <a class="text-accent underline" [href]="href(tool.route)">{{ tool.title }}</a>
              <span class="text-text-muted"> &mdash; {{ tool.description }}</span>
            </li>
          }
        </ul>
      }
      <noscript><p class="mt-6 text-text-muted">The tools need JavaScript to run in your browser.</p></noscript>
    </main>
  `,
})
export class SeoBrowsePage {
  protected readonly counts = SEO_TOOL_COUNTS;
  protected readonly href = pageHref;
  protected readonly groups = SEO_CATEGORIES.map((category) => ({
    id: category.id,
    route: category.route,
    label: categoryLabel(category.id),
    tools: pagesInCategory(category.id),
  }));
  protected readonly crumbs: readonly SeoCrumb[] = [{ name: 'Home', href: '/' }, { name: 'Tools' }];
}
