import { inject } from '@angular/core';
import type { CanMatchFn } from '@angular/router';
import { SAVESPHERE } from './savesphere.token';

/**
 * Matches only where SaveSphere exists (Hub web, and a desktop whose replica is enabled): on Pages, standalone web and a desktop without it the `/savesphere`
 * routes are simply not in the table. A desktop learns its replica status asynchronously, so a hard navigation waits for `ready` once.
 */
export const saveSphereAvailableMatch: CanMatchFn = async () => {
  const port = inject(SAVESPHERE);
  if (port.ready !== undefined) await port.ready;
  return port.available;
};

/** Matches only where the inbox exists (Hub web, Milestone 899): `/savesphere/inbox` is absent elsewhere, and the `:itemId` route does not swallow it because the inbox route is declared first. */
export const saveSphereInboxMatch: CanMatchFn = async () => {
  const port = inject(SAVESPHERE);
  if (port.ready !== undefined) await port.ready;
  return port.available && port.capabilities.inbox;
};

/** Matches only where the vault exists (Hub web; PD-156): `/savesphere/vault` is absent elsewhere, so a desktop or Pages never reaches the vault screens. */
export const saveSphereVaultMatch: CanMatchFn = async () => {
  const port = inject(SAVESPHERE);
  if (port.ready !== undefined) await port.ready;
  return port.available && port.capabilities.vault;
};
