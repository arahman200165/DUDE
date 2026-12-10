import { Injectable, inject } from '@angular/core';
import { WORK_DEVICE_KEY, WORK_DEVICE_NAMESPACE } from '@dude-devtools/persistence';
import { PersistenceService } from '../persistence/persistence.service';

/**
 * Owner of the SaveSphere Work device mode on this device (32-SS3, Milestone 908 part B; PD-193): `__device__:workDevice`, `device` scope (a core entry in `SETTING_DEFINITIONS`), off by
 * default, never synced. The same key is what the desktop Agent reads to label its own captures and to report the mode, and what the Hub-web adapter reads at send time.
 */
@Injectable({ providedIn: 'root' })
export class WorkDeviceService {
  readonly enabled = inject(PersistenceService).signal(WORK_DEVICE_NAMESPACE, WORK_DEVICE_KEY, 'local', false, { writeDefault: false });
}
