import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { Meta, Title } from '@angular/platform-browser';
import type { ToolMetadata } from '@dude-devtools/domain/shared/models/tool-metadata.model';
import { SEO_TOOLS_DATA_KEY } from './seo.routes';

const TITLE = 'DUDE-DevTools: your everyday developer toolbox';
const DESCRIPTION = 'A dense, offline-capable developer workbench of client-side micro-tools. Everything runs in your browser.';

/** Prerendered landing page (server only; the browser replaces it with the real app). */
@Component({
  selector: 'app-seo-landing-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink],
  template: `
    <main class="mx-auto max-w-3xl p-6 text-text">
      <h1 class="text-2xl font-semibold">DUDE-DevTools</h1>
      <p class="mt-3 text-text-muted">{{ description }}</p>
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
export class SeoLandingPage {
  protected readonly description = DESCRIPTION;
  protected readonly tools: readonly ToolMetadata[] = inject(ActivatedRoute).snapshot.data[SEO_TOOLS_DATA_KEY] ?? [];

  constructor() {
    inject(Title).setTitle(TITLE);
    inject(Meta).updateTag({ name: 'description', content: DESCRIPTION });
  }
}
