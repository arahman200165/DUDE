import { ChangeDetectionStrategy, Component } from '@angular/core';
import { CATEGORY_METADATA, TOOL_CATEGORIES } from '@dude-devtools/shared-types/shared/models/tool-category.model';
import { SeoBreadcrumbs, type SeoCrumb } from './seo-breadcrumbs';
import { SEO_RELEASES_URL } from './seo-head';
import { desktopOnlyTools } from './seo-public';
import { SEO_TOOL_COUNTS } from './seo-scope.generated';

export const DESKTOP_SCOOP_COMMAND = 'scoop install https://github.com/arahman200165/DUDE-DevTools/releases/latest/download/dude-devtools.json';
export const DESKTOP_WINGET_COMMAND = 'winget install arahman200165.DUDE-DevTools';

/**
 * The public `/desktop` page (PD-208, Phase 32-DX E3): the Windows download, the unsigned-installer SmartScreen steps, Scoop and WinGet, and every
 * desktop-only tool by category (desktop-only tools get no page of their own). Rendered by both the prerender app and the browser app (outside
 * `ShellLayout`); portable: the registry's metadata and the small scope module only.
 */
@Component({
  selector: 'app-desktop-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [SeoBreadcrumbs],
  template: `
    <main class="mx-auto max-w-3xl p-6 text-text">
      <app-seo-breadcrumbs [crumbs]="crumbs" />
      <h1 class="mt-4 text-2xl font-semibold">DUDE-DevTools for Windows</h1>
      <p class="mt-3 text-text-muted">
        The Windows app has every tool of the web version plus {{ counts.desktopOnly }} desktop-only tools for ports, processes, files, certificates and
        system diagnostics: {{ counts.total }} tools in all. It is free, runs locally and works offline.
      </p>
      <p class="mt-6">
        <a class="inline-block rounded-md bg-accent px-4 py-2 font-semibold text-on-accent hover:brightness-110" [href]="releases" rel="noopener">Download the installer</a>
        <span class="ml-3 text-ui-sm text-text-muted">From GitHub Releases: <code>DUDE-DevTools-Setup-&lt;version&gt;.exe</code>, 64-bit Windows.</span>
      </p>

      <h2 class="mt-8 text-lg font-semibold">The installer is not code-signed</h2>
      <p class="mt-2 text-text-muted">Windows SmartScreen warns about unsigned installers. To install anyway:</p>
      <ol class="mt-2 flex list-decimal flex-col gap-1 pl-6">
        <li>Run the installer. Windows shows &ldquo;Windows protected your PC&rdquo;.</li>
        <li>Choose <strong>More info</strong>, then <strong>Run anyway</strong>.</li>
        <li>Optionally, verify the download first against the <code>SHA256SUMS.txt</code> published with each release: <code>Get-FileHash &lt;file&gt; -Algorithm SHA256</code>.</li>
      </ol>
      <p class="mt-2 text-ui-sm text-text-muted">Smart App Control on Windows 11 can block unsigned programs outright; if it does, it has to be turned off to install.</p>

      <h2 class="mt-8 text-lg font-semibold">Install from the command line</h2>
      <p class="mt-2 text-text-muted">Scoop:</p>
      <pre class="mt-1 overflow-x-auto rounded-sm border border-border bg-panel p-3 text-ui-sm"><code>{{ scoop }}</code></pre>
      <p class="mt-3 text-text-muted">WinGet (once the package is accepted into the WinGet community repository):</p>
      <pre class="mt-1 overflow-x-auto rounded-sm border border-border bg-panel p-3 text-ui-sm"><code>{{ winget }}</code></pre>

      <img
        class="mt-8 h-auto w-full rounded-md border border-border"
        src="/screenshots/desktop-dashboard.png"
        alt="DUDE-DevTools running on Windows with the dashboard, tool categories, and clipboard actions"
        width="1440"
        height="900"
        loading="lazy"
        decoding="async"
      />

      <h2 class="mt-8 text-lg font-semibold">Desktop-only tools</h2>
      <p class="mt-2 text-text-muted">These need access to the local system, so they are in the Windows app only.</p>
      @for (group of groups; track group.id) {
        <h3 class="mt-5 font-semibold">{{ group.label }}</h3>
        <ul class="mt-2 flex flex-col gap-1">
          @for (tool of group.tools; track tool.id) {
            <li><span class="font-medium">{{ tool.title }}</span><span class="text-text-muted"> &mdash; {{ tool.description }}</span></li>
          }
        </ul>
      }

      <p class="mt-8 text-ui-sm text-text-muted">
        Prefer the browser? <a class="text-accent underline" href="/app">Open DUDE-DevTools</a> or <a class="text-accent underline" href="/tools/">browse the web tools</a>.
      </p>
    </main>
  `,
})
export class DesktopPage {
  protected readonly counts = SEO_TOOL_COUNTS;
  protected readonly releases = SEO_RELEASES_URL;
  protected readonly scoop = DESKTOP_SCOOP_COMMAND;
  protected readonly winget = DESKTOP_WINGET_COMMAND;
  protected readonly groups = desktopGroups();
  protected readonly crumbs: readonly SeoCrumb[] = [{ name: 'Home', href: '/' }, { name: 'Download for Windows' }];
}

/** Desktop-only tools grouped in the closed category order, empty categories dropped. */
export function desktopGroups() {
  const tools = desktopOnlyTools();
  return TOOL_CATEGORIES.map((id) => ({ id, label: CATEGORY_METADATA[id].label, tools: tools.filter((tool) => tool.category === id) })).filter(
    (group) => group.tools.length > 0,
  );
}
