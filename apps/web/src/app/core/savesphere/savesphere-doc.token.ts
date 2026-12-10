import { InjectionToken, inject } from '@angular/core';
import { HubWebConnectionService } from '../hub-web/hub-web-connection.service';
import { PLATFORM_BRIDGE } from '../platform/platform-bridge.adapter';
import { PlatformService } from '../platform/platform.service';
import { createDesktopDocTransport } from './desktop-doc.transport';
import { createHubWebDocTransport } from './hub-web-doc.transport';
import { UNAVAILABLE_SAVESPHERE_DOC_TRANSPORT, type SaveSphereDocTransport } from './savesphere-doc-transport';

/**
 * The document link for the current host (PD-158), like `HUB_COLLAB` for collaboration. Hub web talks to `WS /api/v1/savesphere/doc` with the owner's cookie; a desktop
 * with the SaveSphere bridge talks to its replica over IPC (Milestone 878: the same session protocol, so the editor works offline); every other host reports the body
 * as unavailable. Only the lazy editor chunk injects this, so Yjs stays out of the main bundle.
 */
export const SAVESPHERE_DOC_TRANSPORT = new InjectionToken<SaveSphereDocTransport>('DUDE-DevTools SaveSphere document socket', {
  providedIn: 'root',
  factory: () => {
    const platform = inject(PlatformService);
    if (platform.hostKind === 'hub-web') return createHubWebDocTransport({ connection: inject(HubWebConnectionService) });
    if (platform.hostKind === 'desktop') {
      const bridge = inject(PLATFORM_BRIDGE);
      if (bridge.get()?.savesphere !== undefined) return createDesktopDocTransport({ bridge: () => bridge.get()?.savesphere });
    }
    return UNAVAILABLE_SAVESPHERE_DOC_TRANSPORT;
  },
});
