import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';
import { PlatformService } from '../platform/platform.service';
import { PwaInstallService } from '../pwa/pwa-install.service';

/**
 * Guard of the landing route at `/` (PD-210). The landing page is the public website's front door; every host that is
 * already "the app" skips it: the Electron desktop app, the Hub-served web build and an installed (standalone) PWA are
 * sent to the Deck at `/app`, keeping the query string and fragment of the URL they were opened with. The Android app
 * does not load this web build (it is Expo / React Native), so it needs nothing here. The server-only SEO app that
 * prerenders the landing page has its own route table and never runs this guard.
 */
export const landingRedirectGuard: CanActivateFn = (route) => {
  const platform = inject(PlatformService);
  const skipLanding = platform.hostKind !== 'web-standalone' || inject(PwaInstallService).runningInstalled;
  if (!skipLanding) return true;
  return inject(Router).createUrlTree(['/app'], { queryParams: route.queryParams, fragment: route.fragment ?? undefined });
};
