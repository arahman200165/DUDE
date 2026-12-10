import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { Meta, Title } from '@angular/platform-browser';
import type { ToolMetadata } from '@dude-devtools/domain/shared/models/tool-metadata.model';
import { SEO_TOOL_DATA_KEY } from './seo.routes';

/** Prerendered page of one tool (server only; the browser replaces it with the real tool UI). */
@Component({
  selector: 'app-seo-tool-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink],
  template: `
    <main class="mx-auto max-w-3xl p-6 text-text">
      <h1 class="text-2xl font-semibold">{{ tool.title }}</h1>
      <p class="mt-3 text-text-muted">{{ tool.description }}</p>
      <p class="mt-3 text-ui-sm">
        Category: <a class="text-accent underline" [routerLink]="'/tools'" [queryParams]="{ category: tool.category }">{{ tool.category }}</a>
      </p>
      <div id="tool-mount" class="mt-6 rounded-sm border border-border p-4 text-text-muted">Loading tool&hellip;</div>
      <noscript><p class="mt-3 text-text-muted">{{ tool.title }} needs JavaScript to run in your browser.</p></noscript>
    </main>
  `,
})
export class SeoToolPage {
  protected readonly tool: ToolMetadata = inject(ActivatedRoute).snapshot.data[SEO_TOOL_DATA_KEY];

  constructor() {
    inject(Title).setTitle(`${this.tool.title} - DUDE-DevTools`);
    inject(Meta).updateTag({ name: 'description', content: this.tool.description });
  }
}
