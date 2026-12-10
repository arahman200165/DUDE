import { ChangeDetectionStrategy, Component } from '@angular/core';
import { SEO_TOOL_COUNTS } from '../seo-scope.generated';
import type { SeoToolCounts } from '../seo-page.model';

export const COMPARISON_CHECKED = '2026-12-09';

export interface ComparisonSource {
  readonly name: string;
  readonly url: string;
}

/** The projects compared, in column order after DUDE-DevTools. Homepages are the sources named in the footnote. */
export const COMPARISON_SOURCES: readonly ComparisonSource[] = [
  { name: 'DevToys', url: 'https://devtoys.app' },
  { name: 'IT-Tools', url: 'https://it-tools.tech' },
  { name: 'DevUtils', url: 'https://devutils.com' },
];

export interface ComparisonRow {
  readonly label: string;
  /** DUDE-DevTools, then the entries of `COMPARISON_SOURCES` in order. */
  readonly values: readonly [string, string, string, string];
}

export const NOT_STATED = 'Not stated';

/** Facts from each project's own README and website, checked on `COMPARISON_CHECKED`; "Not stated" where the project does not say. */
export function comparisonRows(counts: SeoToolCounts): readonly ComparisonRow[] {
  return [
    { label: 'Platforms', values: ['Windows app and any modern browser', 'Windows, macOS, Linux', 'Any browser', 'macOS'] },
    { label: 'Web app', values: ['Yes', NOT_STATED, 'Yes', NOT_STATED] },
    { label: 'Self-hostable', values: ['Yes (static build, optional Hub)', 'Not applicable (desktop app)', 'Yes (Docker and others)', NOT_STATED] },
    { label: 'Works offline', values: ['Yes (installed web app, desktop app)', 'Yes (default tools)', NOT_STATED, 'Yes'] },
    { label: 'Open source', values: ['Yes, MIT', 'Yes, MIT', 'Yes, GPL-3.0', NOT_STATED] },
    { label: 'Price', values: ['Free', 'Free', NOT_STATED, 'Paid, one-time license from $29 (1 year of updates)'] },
    { label: 'Tools', values: [`${counts.total} (${counts.web} in the browser)`, '30 default, more via extensions', NOT_STATED, '47+'] },
    { label: 'Chain tools into pipelines', values: ['Yes', NOT_STATED, NOT_STATED, NOT_STATED] },
    { label: 'Plugins', values: ['No (tools are added in the repository)', 'Yes (extensions and SDK)', NOT_STATED, NOT_STATED] },
  ];
}

/** The factual comparison table. Server-safe: static data only. */
@Component({
  selector: 'app-landing-comparison',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section aria-labelledby="landing-compare-title" class="mx-auto w-full max-w-6xl px-4 py-12">
      <h2 id="landing-compare-title" class="text-2xl font-semibold text-text">How it compares</h2>
      <p class="mt-2 max-w-2xl text-text-muted">
        These tools make different trade-offs. This is what each project says about itself, nothing more.
      </p>
      <div class="mt-6 overflow-x-auto rounded-md border border-border" role="region" aria-labelledby="landing-compare-title" tabindex="0">
        <table class="w-full min-w-3xl border-collapse text-left text-sm">
          <caption class="border-b border-border bg-panel px-3 py-2 text-left text-ui-sm text-text-muted">
            Checked {{ checked }} against each project's own README and website.
          </caption>
          <thead>
            <tr class="bg-panel-elevated">
              <td class="w-40 px-3 py-2"></td>
              <th scope="col" class="px-3 py-2 font-semibold text-accent">DUDE-DevTools</th>
              @for (source of sources; track source.name) {
                <th scope="col" class="px-3 py-2 font-semibold text-text">{{ source.name }}</th>
              }
            </tr>
          </thead>
          <tbody>
            @for (row of rows; track row.label) {
              <tr class="border-t border-border align-top">
                <th scope="row" class="px-3 py-2 font-medium text-text">{{ row.label }}</th>
                @for (value of row.values; track $index) {
                  <td class="px-3 py-2" [class.text-text]="value !== notStated" [class.text-text-muted]="value === notStated" [class.bg-panel]="$index === 0">{{ value }}</td>
                }
              </tr>
            }
          </tbody>
        </table>
      </div>
      <p class="mt-3 text-ui-sm text-text-muted">
        Sources:
        @for (source of sources; track source.name; let last = $last) {
          <a class="text-accent underline" [href]="source.url" rel="noopener">{{ source.name }}</a>{{ last ? '.' : ', ' }}
        }
        Something out of date? Open an issue and it will be corrected.
      </p>
    </section>
  `,
})
export class LandingComparison {
  protected readonly checked = COMPARISON_CHECKED;
  protected readonly sources = COMPARISON_SOURCES;
  protected readonly rows = comparisonRows(SEO_TOOL_COUNTS);
  protected readonly notStated = NOT_STATED;
}
