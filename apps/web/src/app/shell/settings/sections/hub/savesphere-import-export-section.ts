import { Component } from '@angular/core';
import { SaveSphereDudeExportPanel } from './savesphere-dude-export-panel';
import { SaveSphereDudeImportPanel } from './savesphere-dude-import-panel';
import { SaveSphereImportPanel } from './savesphere-import-panel';

/**
 * Settings > SaveSphere > Import and export (32-SS3, Milestone 913; PD-197, PD-203). Hub-served web only, behind the owner gate, and loaded lazily (`@defer` in `SaveSphereSettings`, so the three panels and their
 * pure rules are a chunk of their own, never part of the Settings or initial bundle). Each panel hides itself when its optional `HubAdminPort` methods are absent.
 */
@Component({
  selector: 'app-savesphere-import-export-section',
  imports: [SaveSphereImportPanel, SaveSphereDudeExportPanel, SaveSphereDudeImportPanel],
  template: `
    <div class="flex flex-col gap-4" data-testid="import-export" role="group" aria-label="Import and export">
      <h2 class="text-ui font-semibold text-text">Import and export</h2>
      <app-savesphere-import-panel />
      <app-savesphere-dude-export-panel />
      <app-savesphere-dude-import-panel />
    </div>
  `,
})
export class SaveSphereImportExportSection {}
