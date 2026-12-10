import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { Meta, Title } from '@angular/platform-browser';
import { TOOL_METADATA } from '@dude-devtools/tool-registry';
import type { ToolMetadata } from '@dude-devtools/domain/shared/models/tool-metadata.model';
import { SEO_TOOLS_DATA_KEY, selectSeoTools } from './seo.routes';

const TITLE = 'DUDE-DevTools: your everyday developer toolbox';
const DESCRIPTION = 'Your everyday developer toolbox. Hundreds of tools. One workspace. Your data stays yours.';

/**
 * The public landing page at `/` (PD-210). It renders from BOTH the browser app (outside `ShellLayout`, no sidebar) and the
 * server-only SEO app that prerenders it, so it uses no browser API and imports only the registry's portable metadata
 * (never `TOOL_DEFINITIONS` or a tool binding). The prerender passes the tool list as route data; the browser derives the same list.
 */
@Component({
  selector: 'app-landing-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink],
  template: `
    <main class="mx-auto max-w-3xl p-6 text-text">
      <h1 class="text-2xl font-semibold">DUDE-DevTools</h1>
      <p class="mt-3 text-text-muted">{{ description }}</p>
      <p class="mt-4">
        <a class="inline-block rounded-sm bg-accent px-4 py-2 font-semibold text-on-accent" routerLink="/app">Open DUDE-DevTools</a>
      </p>
      <h2 class="mt-6 text-lg font-semibold">Popular tools</h2>
      <ul class="mt-2 flex flex-col gap-1">
        @for (tool of tools; track tool.id) {
          <li>
            <a class="text-accent underline" [routerLink]="tool.route">{{ tool.title }}</a>
            <span class="text-text-muted"> &mdash; {{ tool.description }}</span>
          </li>
        }
      </ul>
      <noscript><p class="mt-6 text-text-muted">DUDE-DevTools needs JavaScript to run its tools.</p></noscript>
    </main>
  `,
})
export class LandingPage {
  protected readonly description = DESCRIPTION;
  protected readonly tools: readonly ToolMetadata[] = inject(ActivatedRoute).snapshot.data[SEO_TOOLS_DATA_KEY] ?? selectSeoTools(TOOL_METADATA);

  constructor() {
    inject(Title).setTitle(TITLE);
    inject(Meta).updateTag({ name: 'description', content: DESCRIPTION });
  }
}
