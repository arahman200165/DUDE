import { Component, computed, inject, input, output } from '@angular/core';
import { RouterLink } from '@angular/router';
import { HOME_VIEW_ALL, homeSectionView, type HomeSection, type SaveSphereHomeSectionId } from '../../../core/savesphere/savesphere-home';
import { SaveSphereNavigator } from '../../../core/savesphere/savesphere-navigator';
import { DashboardPanel } from '../../../shared/components/dashboard-panel/dashboard-panel';

/**
 * One SaveSphere Home panel body (Recent notes, Pinned, Needs review): compact rows that link to the item, honest loading, empty, error (with Retry) and
 * unavailable states, and a "View all" that opens the library on the matching slice. Presentational: the panel owns the load, the view model is
 * `homeSectionView` (pure, specced). Tokens only; every flag is a text label.
 */
@Component({
  selector: 'app-savesphere-home-section',
  imports: [DashboardPanel, RouterLink],
  template: `
    <app-dashboard-panel
      [title]="title()"
      [loading]="view().state === 'loading'"
      [empty]="view().state !== 'rows' && view().state !== 'loading'"
      [viewAllLabel]="view().state === 'rows' || view().state === 'empty' ? viewAll().label : undefined"
      (viewAll)="openViewAll()"
    >
      @if (view().state === 'rows') {
        <ul class="divide-y divide-border" [attr.aria-label]="title()">
          @for (row of view().rows; track row.id) {
            <li class="flex items-baseline gap-1.5 py-1" [attr.data-item-id]="row.id">
              <a
                [routerLink]="['/savesphere', row.id]"
                class="min-w-0 flex-1 truncate text-ui text-text hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent"
              >{{ row.title }}</a>
              @for (flag of row.flags; track flag) {
                <span class="shrink-0 rounded-sm border border-border px-1 text-ui-xs text-text">{{ flag }}</span>
              }
              <span class="shrink-0 text-ui-xs text-text-muted" [attr.title]="row.updatedIso">{{ row.updated }}</span>
            </li>
          }
        </ul>
      }
      <ng-container panelEmpty>
        <p class="text-ui text-text-muted" [attr.role]="view().state === 'error' ? 'alert' : null">{{ view().message }}</p>
        @if (view().state === 'error') {
          <button type="button" class="dude-chip dude-chip-off" (click)="retry.emit()">Retry</button>
        }
      </ng-container>
    </app-dashboard-panel>
  `,
})
export class SaveSphereHomeSection {
  readonly id = input.required<SaveSphereHomeSectionId>();
  readonly title = input.required<string>();
  readonly section = input.required<HomeSection>();
  readonly limit = input.required<number>();
  readonly retry = output<void>();

  private readonly navigator = inject(SaveSphereNavigator);

  protected readonly view = computed(() => homeSectionView(this.id(), this.section(), Date.now(), this.limit()));
  protected readonly viewAll = computed(() => HOME_VIEW_ALL[this.id()]);

  protected openViewAll(): void {
    void this.navigator.openLibrary(this.viewAll().filters);
  }
}
