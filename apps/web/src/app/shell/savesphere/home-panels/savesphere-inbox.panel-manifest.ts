import { inject } from '@angular/core';
import { HOME_LIMIT } from '../../../core/savesphere/savesphere-home';
import { SAVESPHERE } from '../../../core/savesphere/savesphere.token';
import type { PanelDefinition } from "@dude-devtools/domain/shared/models/panel-definition.model";

/** The SaveSphere inbox: how many captures are waiting and the latest few. Shown only where the inbox exists (Hub web); in the picker only (not in the shipped default layout, so no existing Home changes). */
export const panel: PanelDefinition = {
  id: 'savesphere-inbox',
  title: 'Inbox',
  description: 'How many captures are waiting in your SaveSphere inbox, and the latest ones.',
  load: () => import('./savesphere-home-panels').then((m) => m.SaveSphereInboxPanel),
  size: { minW: 4, minH: 2 },
  config: [{ key: 'limit', label: 'Items to show', type: 'number', min: HOME_LIMIT.min, max: HOME_LIMIT.max, default: HOME_LIMIT.default }],
  dataDependencies: ['savesphere'],
  showWhen: () => {
    const port = inject(SAVESPHERE);
    return port.available && port.capabilities.inbox;
  },
  deferUntilVisible: true,
};
