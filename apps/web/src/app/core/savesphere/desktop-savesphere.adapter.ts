import type { SaveSpherePort } from './savesphere.port';
import { createUnavailableSaveSphere } from './unavailable-savesphere.adapter';

/**
 * The desktop adapter. The desktop reads SaveSphere from its Agent-owned replica over IPC, and that replica and its bridge arrive with Milestone 878
 * (PD-169), so for now the desktop reports the destination unavailable like Pages does. Milestone 878 replaces this body with the IPC-backed port (the
 * interface does not change) and flips `available` on while the device is enrolled with a Hub.
 */
export function createDesktopSaveSphere(): SaveSpherePort {
  return createUnavailableSaveSphere('desktop', 'SaveSphere is not available on the desktop yet. Open your Hub in a browser to use it.');
}
