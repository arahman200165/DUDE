import { Component, effect, inject, untracked } from '@angular/core';
import { HOME_LIMIT, type SaveSphereHomeSectionId, REMINDERS_PLACEHOLDER, RESURFACED_PLACEHOLDER } from '../../../core/savesphere/savesphere-home';
import { SaveSphereHomeStore } from '../../../core/savesphere/savesphere-home.store';
import { DashboardPanel } from '../../../shared/components/dashboard-panel/dashboard-panel';
import { PANEL_CONTEXT, panelNumber } from '../../../shared/models/panel-context.model';
import { SaveSphereHomeSection } from './savesphere-home-section';

/** Shared by the three data panels: loads its section when it mounts and again when `limit` changes, reads it through `SaveSphereHomeStore`, never the port. */
abstract class SaveSphereHomeDataPanel {
  private readonly context = inject(PANEL_CONTEXT, { optional: true });
  protected readonly store = inject(SaveSphereHomeStore);
  protected abstract readonly sectionId: SaveSphereHomeSectionId;
  protected abstract readonly heading: string;

  protected limit(): number {
    return panelNumber(this.context, 'limit', HOME_LIMIT.default);
  }

  protected readonly reload = () => void this.store.load(this.sectionId, this.limit());

  constructor() {
    effect(() => {
      const limit = this.limit();
      untracked(() => void this.store.load(this.sectionId, limit));
    });
  }
}

const SECTION_TEMPLATE = `<app-savesphere-home-section [id]="sectionId" [title]="heading" [section]="store.section(sectionId)()" [limit]="limit()" (retry)="reload()" />`;

@Component({ selector: 'app-savesphere-recent-panel', imports: [SaveSphereHomeSection], template: SECTION_TEMPLATE })
export class SaveSphereRecentPanel extends SaveSphereHomeDataPanel {
  protected readonly sectionId = 'recent';
  protected readonly heading = 'Recent notes';
}

@Component({ selector: 'app-savesphere-pinned-panel', imports: [SaveSphereHomeSection], template: SECTION_TEMPLATE })
export class SaveSpherePinnedPanel extends SaveSphereHomeDataPanel {
  protected readonly sectionId = 'pinned';
  protected readonly heading = 'Pinned notes';
}

@Component({ selector: 'app-savesphere-needs-review-panel', imports: [SaveSphereHomeSection], template: SECTION_TEMPLATE })
export class SaveSphereNeedsReviewPanel extends SaveSphereHomeDataPanel {
  protected readonly sectionId = 'review';
  protected readonly heading = 'Needs review';
}

/** Honest placeholders (PD-160): resurfacing and reminders arrive with 32-SS5, so these panels say so and read nothing. */
@Component({
  selector: 'app-savesphere-resurfaced-panel',
  imports: [DashboardPanel],
  template: `<app-dashboard-panel title="Resurfaced" [empty]="true"><p panelEmpty class="text-ui text-text-muted">{{ message }}</p></app-dashboard-panel>`,
})
export class SaveSphereResurfacedPanel {
  protected readonly message = RESURFACED_PLACEHOLDER;
}

@Component({
  selector: 'app-savesphere-reminders-panel',
  imports: [DashboardPanel],
  template: `<app-dashboard-panel title="Reminders" [empty]="true"><p panelEmpty class="text-ui text-text-muted">{{ message }}</p></app-dashboard-panel>`,
})
export class SaveSphereRemindersPanel {
  protected readonly message = REMINDERS_PLACEHOLDER;
}
