import { inject } from '@angular/core';
import { HOME_LIMIT } from '../../../core/savesphere/savesphere-home';
import { SAVESPHERE } from '../../../core/savesphere/savesphere.token';
import type { PanelDefinition } from "@dude-devtools/domain/shared/models/panel-definition.model";

/** Notes you edited most recently in SaveSphere. Shown only where SaveSphere exists (Hub web); in the picker only (not in the shipped default layout, so no existing Home changes). */
export const panel: PanelDefinition = {
  id: 'savesphere-recent',
  title: 'Recent notes',
  description: 'Notes you edited most recently in SaveSphere.',
  load: () => import('./savesphere-home-panels').then((m) => m.SaveSphereRecentPanel),
  size: { minW: 4, minH: 2 },
  config: [{ key: 'limit', label: 'Notes to show', type: 'number', min: HOME_LIMIT.min, max: HOME_LIMIT.max, default: HOME_LIMIT.default }],
  dataDependencies: ['savesphere'],
  showWhen: () => inject(SAVESPHERE).available,
  deferUntilVisible: true,
};
