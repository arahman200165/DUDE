import { inject } from '@angular/core';
import { SAVESPHERE } from '../../../core/savesphere/savesphere.token';
import type { PanelDefinition } from "@dude-devtools/domain/shared/models/panel-definition.model";

/** Quick capture: type, paste a link or a file straight into your SaveSphere inbox. Shown only where the inbox exists (Hub web); in the picker only (not in the shipped default layout, so no existing Home changes). */
export const panel: PanelDefinition = {
  id: 'savesphere-capture',
  title: 'Quick capture',
  description: 'Save text, a link or a file to your SaveSphere inbox.',
  load: () => import('./savesphere-home-panels').then((m) => m.SaveSphereCapturePanel),
  size: { minW: 4, minH: 2 },
  dataDependencies: ['savesphere'],
  showWhen: () => {
    const port = inject(SAVESPHERE);
    return port.available && port.capabilities.inbox;
  },
  deferUntilVisible: true,
};
