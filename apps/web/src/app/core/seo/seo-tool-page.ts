import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { SeoBreadcrumbs, type SeoCrumb } from './seo-breadcrumbs';
import type { SeoToolPageData } from './seo-page.model';
import { SEO_TOOL_DATA_KEY } from './seo.routes';
import { categoryLabel, pageHref, relatedPages } from './seo-site';

/**
 * Prerendered page of one web-capable tool (server only; the browser replaces it with the real tool UI). It is the SEO shell of PD-207: headline,
 * intro, how-to, FAQ, related tools and the mount point the tool loads into when JavaScript runs. The head is written by `SeoTitleStrategy`.
 */
@Component({
  selector: 'app-seo-tool-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [SeoBreadcrumbs],
  template: `
    <main class="mx-auto max-w-3xl p-6 text-text">
      <app-seo-breadcrumbs [crumbs]="crumbs" />
      <h1 class="mt-4 text-2xl font-semibold">{{ page.headline }}</h1>
      <p class="mt-3 text-text-muted">{{ page.intro }}</p>
      <div id="tool-mount" class="mt-6 rounded-sm border border-border p-4 text-text-muted">
        Loading {{ page.title }}&hellip; The tool opens here as soon as JavaScript runs; it works offline once loaded.
      </div>
      <noscript><p class="mt-3 text-text-muted">{{ page.title }} needs JavaScript to run in your browser.</p></noscript>

      <h2 class="mt-6 text-lg font-semibold">How to use {{ page.title }}</h2>
      <ol class="mt-2 flex list-decimal flex-col gap-1 pl-6">
        @for (step of page.steps; track $index) {
          <li>{{ step }}</li>
        }
      </ol>

      @if (page.desktopNotes.length > 0) {
        <h2 class="mt-6 text-lg font-semibold">What the web version cannot do</h2>
        <ul class="mt-2 flex list-disc flex-col gap-1 pl-6">
          @for (note of page.desktopNotes; track $index) {
            <li>{{ note }}</li>
          }
        </ul>
        <p class="mt-2 text-text-muted">The <a class="text-accent underline" href="/desktop/">Windows app</a> covers these.</p>
      }

      @if (page.faq.length > 0) {
        <h2 class="mt-6 text-lg font-semibold">Frequently asked questions</h2>
        <dl class="mt-2 flex flex-col gap-3">
          @for (entry of page.faq; track entry.q) {
            <div>
              <dt class="font-semibold">{{ entry.q }}</dt>
              <dd class="text-text-muted">{{ entry.a }}</dd>
            </div>
          }
        </dl>
      }

      @if (related.length > 0) {
        <h2 class="mt-6 text-lg font-semibold">Related tools</h2>
        <ul class="mt-2 flex flex-col gap-1">
          @for (tool of related; track tool.id) {
            <li><a class="text-accent underline" [href]="href(tool.route)">{{ tool.title }}</a></li>
          }
        </ul>
      }

      <p class="mt-6 text-ui-sm text-text-muted">
        More <a class="text-accent underline" [href]="href(categoryRoute)">{{ category }} tools</a>, or
        <a class="text-accent underline" href="/tools/">browse all tools</a>.
      </p>
    </main>
  `,
})
export class SeoToolPage {
  protected readonly page: SeoToolPageData = inject(ActivatedRoute).snapshot.data[SEO_TOOL_DATA_KEY];
  protected readonly related = relatedPages(this.page);
  protected readonly category = categoryLabel(this.page.category);
  protected readonly categoryRoute = `/tools/category/${this.page.category}`;
  protected readonly href = pageHref;
  protected readonly crumbs: readonly SeoCrumb[] = [
    { name: 'Home', href: '/' },
    { name: 'Tools', href: '/tools/' },
    { name: this.category, href: pageHref(this.categoryRoute) },
    { name: this.page.title },
  ];
}
