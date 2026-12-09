import { InjectionToken } from '@angular/core';

/** How often the import and export screens ask the Hub about a running job (a spec provides a few milliseconds). */
export const SAVESPHERE_POLL_MS = new InjectionToken<number>('SaveSphere import and export poll interval in milliseconds', { providedIn: 'root', factory: () => 3_000 });
