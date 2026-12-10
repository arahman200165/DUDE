import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';
import { TOOL_CATEGORIES, type ToolCategory } from '@dude-devtools/shared-types/shared/models/tool-category.model';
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
  if (!skipsPublicPages()) return true;
  return inject(Router).createUrlTree(['/app'], { queryParams: route.queryParams, fragment: route.fragment ?? undefined });
};

/** True on every host that is already "the app": desktop, the Hub web build and an installed PWA. Only a browser tab on the public web shows public pages. */
function skipsPublicPages(): boolean {
  return inject(PlatformService).hostKind !== 'web-standalone' || inject(PwaInstallService).runningInstalled;
}

/** Guard of the public `/desktop` page (PD-208): app hosts go to the Deck instead. */
export const publicPageGuard: CanActivateFn = () => (skipsPublicPages() ? inject(Router).createUrlTree(['/app']) : true);

/**
 * Guard of the public category page `/tools/category/:category` (PD-208). App hosts, and an unknown category, get the app's own Browse Tools
 * instead (filtered to the category when it exists).
 */
export const categoryPageGuard: CanActivateFn = (route) => {
  const category = route.paramMap.get('category');
  const known = category !== null && TOOL_CATEGORIES.includes(category as ToolCategory);
  if (known && !skipsPublicPages()) return true;
  return inject(Router).createUrlTree(['/tools'], { queryParams: known ? { category } : {} });
};
