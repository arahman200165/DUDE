import { Component, inject } from '@angular/core';
import { HubOwnerSession } from './hub/hub-owner-session.service';
import { OwnerGate } from './hub/owner-gate';
import { SaveSphereCaptureTokensPanel } from './hub/savesphere-capture-tokens-panel';
import { SaveSphereExtensionOriginsPanel } from './hub/savesphere-extension-origins-panel';

/**
 * Settings > SaveSphere (Hub-served web only; 32-SS3, Milestone 900 part B; PD-189): the capture tokens and the extension-origin allowlist, behind the owner gate like Devices and Security (the routes need
 * the owner session, so the panels only exist, and only load, while there is one).
 */
@Component({
  selector: 'app-savesphere-settings',
  imports: [OwnerGate, SaveSphereCaptureTokensPanel, SaveSphereExtensionOriginsPanel],
  template: `
    <div class="flex flex-col gap-4">
      <app-owner-gate />
      @if (session.signedIn()) {
        <app-savesphere-capture-tokens-panel />
        <app-savesphere-extension-origins-panel />
      }
    </div>
  `,
})
export class SaveSphereSettings {
  protected readonly session = inject(HubOwnerSession);
}
