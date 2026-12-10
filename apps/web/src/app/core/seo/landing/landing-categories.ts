import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { RouterLink } from '@angular/router';
import type { ToolMetadata } from '@dude-devtools/domain/shared/models/tool-metadata.model';
import type { ToolCategory } from '@dude-devtools/shared-types/shared/models/tool-category.model';
import { SEO_CATEGORIES, SEO_TOOL_COUNTS } from '../seo-scope.generated';

/**
 * The landing page is a marketing surface, so the "Popular tools" list names well-known tools by id. This is the one place that does it.
 * Titles and routes always come from the registry, and an id the registry does not know is dropped (see `selectPopularTools`), so renaming
 * or removing a tool can never break the page.
 */
export const LANDING_POPULAR_TOOL_IDS: readonly string[] = [
  'json',
  'jwt',
  'regex',
  'base64',
  'sql-formatter-tool',
  'yaml-json',
  'diff',
  'hash',
  'uuid',
  'cron',
  'unix-timestamp',
  'url-encode',
];

/** The popular tools present in `metadata`, in the order of `LANDING_POPULAR_TOOL_IDS`. */
export function selectPopularTools(metadata: readonly ToolMetadata[], ids: readonly string[] = LANDING_POPULAR_TOOL_IDS): readonly ToolMetadata[] {
  const byId = new Map(metadata.map((tool) => [tool.id, tool]));
  return ids.flatMap((id) => {
    const tool = byId.get(id);
    return tool ? [tool] : [];
  });
}

/** Literal class names (so Tailwind generates them) for the small colored marker of each category. */
export const CATEGORY_DOT_CLASS: Readonly<Record<ToolCategory, string>> = {
  data: 'bg-cat-data',
  text: 'bg-cat-text',
  encoding: 'bg-cat-encoding',
  security: 'bg-cat-security',
  'date-time': 'bg-cat-date-time',
  web: 'bg-cat-web',
  developer: 'bg-cat-developer',
  documents: 'bg-cat-documents',
};

/** The category grid and the popular tools list. Server-safe: static data and the tools passed in. */
@Component({
  selector: 'app-landing-categories',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink],
  template: `
    <section aria-labelledby="landing-categories-title" class="mx-auto w-full max-w-6xl px-4 py-12">
      <h2 id="landing-categories-title" class="text-2xl font-semibold text-text">Find a tool</h2>
      <p class="mt-2 max-w-2xl text-text-muted">
        {{ counts.total }} tools in 8 categories. {{ counts.web }} of them run right in the browser.
      </p>
      <ul class="mt-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        @for (category of categories; track category.id) {
          <li>
            <a
              class="flex h-full flex-col gap-1 rounded-md border border-border bg-panel p-3 hover:border-accent focus-visible:outline-2"
              [href]="category.route + '/'"
            >
              <span class="flex items-center gap-2 font-semibold text-text">
                <span aria-hidden="true" class="inline-block h-2 w-2 rounded-sm" [class]="dot[category.id]"></span>
                {{ category.label }}
              </span>
              <span class="text-ui-sm text-text-muted">{{ category.toolCount }} tools</span>
            </a>
          </li>
        }
      </ul>

      <h3 class="mt-8 text-lg font-semibold text-text">Popular tools</h3>
      <ul class="mt-3 grid gap-x-6 gap-y-2 sm:grid-cols-2 lg:grid-cols-3">
        @for (tool of popular(); track tool.id) {
          <li>
            <a class="font-medium text-accent underline" [routerLink]="tool.route">{{ tool.title }}</a>
          </li>
        }
      </ul>
      <p class="mt-4">
        <a class="text-accent underline" routerLink="/tools">Browse all {{ counts.total }} tools</a>
      </p>
    </section>
  `,
})
export class LandingCategories {
  readonly popular = input.required<readonly ToolMetadata[]>();
  protected readonly categories = SEO_CATEGORIES;
  protected readonly counts = SEO_TOOL_COUNTS;
  protected readonly dot = CATEGORY_DOT_CLASS;
}
