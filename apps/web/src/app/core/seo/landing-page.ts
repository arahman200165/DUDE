import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { TOOL_METADATA } from '@dude-devtools/tool-registry';
import type { ToolMetadata } from '@dude-devtools/domain/shared/models/tool-metadata.model';
import { LandingCategories, selectPopularTools } from './landing/landing-categories';
import { LandingComparison } from './landing/landing-comparison';
import { SEO_TOOL_COUNTS } from './seo-scope.generated';
import { SEO_TOOLS_DATA_KEY, selectSeoTools } from './seo.routes';

interface LandingValueProp {
  readonly title: string;
  readonly text: string;
}

const LANDING_VALUE_PROPS: readonly LandingValueProp[] = [
  { title: 'Private by default', text: 'Tools run on your machine, in the browser or on the desktop. Nothing is uploaded unless a tool says so.' },
  { title: 'Works offline', text: 'Install the web app or the Windows app and keep working without a connection.' },
  { title: 'Chain tools into pipelines', text: 'Compose tools into a pipeline and re-run it, instead of copying results between tabs.' },
  { title: 'Desktop and web, same tools', text: 'Everything that can run in a browser does. The Windows app adds system and network tools.' },
];

const LANDING_GITHUB_URL = 'https://github.com/arahman200165/DUDE-DevTools';
const LANDING_SCREENSHOT = { src: '/screenshots/deck-wide.png', width: 1280, height: 800 } as const;

/**
 * The public landing page at `/` (PD-210, Phase 32-DX E2). It renders from BOTH the browser app (outside `ShellLayout`, no sidebar) and the
 * server-only SEO app that prerenders it, so it uses no browser API and imports only the registry's portable metadata
 * (never `TOOL_DEFINITIONS` or a tool binding) and the small `seo-scope.generated` module (never the large page data). The head comes from the
 * route's `SeoHeadData` (server) or `AppTitleStrategy` (browser). The popular tools come from `TOOL_METADATA`; the tool list the prerender passes as route data
 * (or the browser's `selectSeoTools` list) is only the fallback if none of the popular tools exist.
 */
@Component({
  selector: 'app-landing-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, LandingCategories, LandingComparison],
  template: `
    <div class="min-h-screen bg-bg text-text">
      <header class="border-b border-border">
        <nav aria-label="Main" class="mx-auto flex w-full max-w-6xl flex-wrap items-center justify-between gap-x-6 gap-y-2 px-4 py-3">
          <span class="font-semibold tracking-wide text-text">DUDE-DevTools</span>
          <ul class="flex flex-wrap items-center gap-x-4 gap-y-1 text-ui-sm">
            <li><a class="text-text-muted hover:text-text" routerLink="/tools">Tools</a></li>
            <li><a class="text-text-muted hover:text-text" href="/desktop/">Desktop</a></li>
            <li><a class="text-text-muted hover:text-text" [href]="github">GitHub</a></li>
            <li><a class="font-semibold text-accent" routerLink="/app">Open app</a></li>
          </ul>
        </nav>
      </header>

      <main id="main">
        <section aria-labelledby="landing-title" class="mx-auto w-full max-w-6xl px-4 pb-6 pt-12">
          <img src="/brand/dude-logo-lockup.svg" alt="DUDE-DevTools" width="550" height="180" class="dude-only-dark h-auto w-64" />
          <img src="/brand/dude-logo-lockup-light.svg" alt="DUDE-DevTools" width="550" height="180" class="dude-only-light h-auto w-64" />
          <h1 id="landing-title" class="mt-6 max-w-3xl text-4xl font-semibold leading-tight text-text sm:text-5xl">Your everyday developer toolbox.</h1>
          <p class="mt-4 max-w-2xl text-lg text-text-muted">Hundreds of tools. One workspace. Your data stays yours.</p>
          <p class="mt-6 flex flex-wrap gap-3">
            <a class="inline-block rounded-md bg-accent px-4 py-2 font-semibold text-on-accent hover:brightness-110" routerLink="/app">Open DUDE-DevTools</a>
            <a class="inline-block rounded-md border border-border bg-panel px-4 py-2 font-semibold text-text hover:border-accent" href="/desktop/">Download for Windows</a>
          </p>
          <form role="search" action="/tools" method="get" class="mt-6 flex max-w-xl gap-2">
            <label for="landing-search" class="sr-only">Search {{ counts.total }} tools</label>
            <input
              id="landing-search"
              name="q"
              type="search"
              autocomplete="off"
              placeholder="Search {{ counts.total }} tools: json, jwt, base64, cron"
              class="min-w-0 flex-1 rounded-md border border-border bg-panel px-3 py-2 text-text placeholder:text-text-muted focus:outline-none focus:ring-1 focus:ring-accent"
            />
            <button type="submit" class="rounded-md border border-border bg-panel-elevated px-4 py-2 font-semibold text-text hover:border-accent">Search</button>
          </form>
        </section>

        <section aria-labelledby="landing-values-title" class="mx-auto w-full max-w-6xl px-4 py-12">
          <h2 id="landing-values-title" class="sr-only">Why DUDE-DevTools</h2>
          <ul class="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            @for (prop of valueProps; track prop.title) {
              <li class="rounded-md border border-border border-t-accent bg-panel p-4">
                <h3 class="font-semibold text-text">{{ prop.title }}</h3>
                <p class="mt-2 text-ui-sm text-text-muted">{{ prop.text }}</p>
              </li>
            }
          </ul>
        </section>

        <section aria-labelledby="landing-shot-title" class="mx-auto w-full max-w-6xl px-4 py-6">
          <h2 id="landing-shot-title" class="sr-only">The workspace</h2>
          <figure>
            <img
              [src]="screenshot.src"
              [attr.width]="screenshot.width"
              [attr.height]="screenshot.height"
              loading="lazy"
              alt="The DUDE-DevTools dashboard: a paste box that suggests a tool, and every tool grouped by category in a searchable grid."
              class="h-auto w-full rounded-md border border-border"
            />
            <figcaption class="mt-2 text-ui-sm text-text-muted">The Deck: paste anything or browse every tool by category.</figcaption>
          </figure>
        </section>

        <app-landing-categories [popular]="popular" />
        <app-landing-comparison />
      </main>

      <footer class="border-t border-border bg-panel">
        <div class="mx-auto flex w-full max-w-6xl flex-col gap-4 px-4 py-6 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <p class="font-semibold text-text">DUDE-DevTools</p>
            <p class="mt-1 text-ui-sm text-text-muted">No tracking. No account. MIT licensed.</p>
          </div>
          <nav aria-label="Footer">
            <ul class="flex flex-wrap gap-x-4 gap-y-1 text-ui-sm">
              <li><a class="text-accent underline" routerLink="/app">Open the app</a></li>
              <li><a class="text-accent underline" routerLink="/tools">All tools</a></li>
              <li><a class="text-accent underline" href="/desktop/">Windows app</a></li>
              <li><a class="text-accent underline" [href]="github" rel="noopener">GitHub</a></li>
            </ul>
          </nav>
        </div>
      </footer>
      <noscript><p class="px-4 py-3 text-center text-text-muted">DUDE-DevTools needs JavaScript to run its tools.</p></noscript>
    </div>
  `,
})
export class LandingPage {
  protected readonly counts = SEO_TOOL_COUNTS;
  protected readonly github = LANDING_GITHUB_URL;
  protected readonly screenshot = LANDING_SCREENSHOT;
  protected readonly valueProps = LANDING_VALUE_PROPS;
  protected readonly popular: readonly ToolMetadata[] = this.pickPopular();

  private pickPopular(): readonly ToolMetadata[] {
    const popular = selectPopularTools(TOOL_METADATA);
    if (popular.length > 0) return popular;
    return inject(ActivatedRoute).snapshot.data[SEO_TOOLS_DATA_KEY] ?? selectSeoTools(TOOL_METADATA);
  }
}
