import { ChangeDetectionStrategy, Component, input } from '@angular/core';

export interface SeoCrumb {
  readonly name: string;
  /** A site path with its trailing slash; omitted on the current page. */
  readonly href?: string;
}

/** Breadcrumb trail of a prerendered page (plain anchors with trailing-slash hrefs; server-only pages never navigate client-side). */
@Component({
  selector: 'app-seo-breadcrumbs',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <nav aria-label="Breadcrumb">
      <ol class="flex flex-wrap gap-1 text-ui-sm text-text-muted">
        @for (crumb of crumbs(); track crumb.name; let last = $last) {
          <li>
            @if (crumb.href && !last) {
              <a class="text-accent underline" [href]="crumb.href">{{ crumb.name }}</a>
              <span aria-hidden="true"> /</span>
            } @else {
              <span aria-current="page">{{ crumb.name }}</span>
            }
          </li>
        }
      </ol>
    </nav>
  `,
})
export class SeoBreadcrumbs {
  readonly crumbs = input.required<readonly SeoCrumb[]>();
}
