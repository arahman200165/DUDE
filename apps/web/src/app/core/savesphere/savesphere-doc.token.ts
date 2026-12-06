import { InjectionToken, inject } from '@angular/core';
import { HubWebConnectionService } from '../hub-web/hub-web-connection.service';
import { PlatformService } from '../platform/platform.service';
import { createHubWebDocTransport } from './hub-web-doc.transport';
import { UNAVAILABLE_SAVESPHERE_DOC_TRANSPORT, type SaveSphereDocTransport } from './savesphere-doc-transport';

/**
 * The Hub document socket for the current host (PD-158), like `HUB_COLLAB` for collaboration. Hub web talks to `WS /api/v1/savesphere/doc` with the owner's
 * cookie; every other host reports the body as unavailable (a desktop gets its replica editor at Milestone 878). Only the lazy editor chunk injects this.
 */
export const SAVESPHERE_DOC_TRANSPORT = new InjectionToken<SaveSphereDocTransport>('DUDE SaveSphere document socket', {
  providedIn: 'root',
  factory: () => (inject(PlatformService).hostKind === 'hub-web' ? createHubWebDocTransport({ connection: inject(HubWebConnectionService) }) : UNAVAILABLE_SAVESPHERE_DOC_TRANSPORT),
});
