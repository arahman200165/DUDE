import { inject } from '@angular/core';
import { SAVESPHERE } from '../../../core/savesphere/savesphere.token';
import type { PanelDefinition } from "@dude-devtools/domain/shared/models/panel-definition.model";

/** Notes SaveSphere brings back to you (arrives in a later release). Shown only where SaveSphere exists (Hub web); in the picker only (not in the shipped default layout, so no existing Home changes). */
export const panel: PanelDefinition = {
  id: 'savesphere-resurfaced',
  title: 'Resurfaced',
  description: 'Notes SaveSphere brings back to you (arrives in a later release).',
  load: () => import('./savesphere-home-panels').then((m) => m.SaveSphereResurfacedPanel),
  size: { minW: 4, minH: 2 },
  dataDependencies: ['savesphere'],
  showWhen: () => inject(SAVESPHERE).available,
  deferUntilVisible: true,
};
