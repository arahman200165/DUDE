import { inject } from '@angular/core';
import { SAVESPHERE } from '../../../core/savesphere/savesphere.token';
import type { PanelDefinition } from "@dude-devtools/domain/shared/models/panel-definition.model";

/** SaveSphere reminders (arrives in a later release). Shown only where SaveSphere exists (Hub web); in the picker only (not in the shipped default layout, so no existing Home changes). */
export const panel: PanelDefinition = {
  id: 'savesphere-reminders',
  title: 'Reminders',
  description: 'SaveSphere reminders (arrives in a later release).',
  load: () => import('./savesphere-home-panels').then((m) => m.SaveSphereRemindersPanel),
  size: { minW: 4, minH: 2 },
  dataDependencies: ['savesphere'],
  showWhen: () => inject(SAVESPHERE).available,
  deferUntilVisible: true,
};
