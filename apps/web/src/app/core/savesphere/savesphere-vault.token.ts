import { InjectionToken, inject } from '@angular/core';
import { loadHubClient } from '../hub/hub-client-loader';
import { HubStepUpService } from '../hub/hub-step-up.service';
import type { HostKind } from '../platform/host-kind';
import { PlatformService } from '../platform/platform.service';
import { createHubWebSaveSphereVault } from './hub-web-savesphere-vault.adapter';
import type { SaveSphereVaultPort } from './savesphere-vault.port';
import { createUnavailableSaveSphereVault } from './unavailable-savesphere-vault.adapter';

/**
 * The vault adapter a host gets (pure, so the choice is testable without DI): only Hub web is real. A desktop renderer holds no Hub credential and the vault
 * is never in its replica, so it (like Pages and standalone web) answers "the vault needs the Hub".
 */
export function selectSaveSphereVaultPort(hostKind: HostKind, hubWeb: () => SaveSphereVaultPort): SaveSphereVaultPort {
  switch (hostKind) {
    case 'hub-web':
      return hubWeb();
    case 'desktop':
      return createUnavailableSaveSphereVault('desktop');
    default:
      return createUnavailableSaveSphereVault();
  }
}

/** The vault of the current host (32-SS2, Milestone 883). Deliberately NOT wrapped by the opt-in read cache: the vault is never written to browser storage. */
export const SAVESPHERE_VAULT = new InjectionToken<SaveSphereVaultPort>('DUDE-DevTools SaveSphere vault', {
  providedIn: 'root',
  factory: () => {
    const platform = inject(PlatformService);
    return selectSaveSphereVaultPort(platform.hostKind, () => {
      const stepUp = inject(HubStepUpService);
      return createHubWebSaveSphereVault({ loadApiClient: loadHubClient, requestStepUp: (message) => stepUp.ask(message) });
    });
  },
});
