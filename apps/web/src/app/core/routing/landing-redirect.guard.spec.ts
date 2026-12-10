import { TestBed } from '@angular/core/testing';
import { ActivatedRouteSnapshot, Router, RouterStateSnapshot, UrlTree } from '@angular/router';
import { PlatformService } from '../platform/platform.service';
import type { HostKind } from '../platform/host-kind';
import { PwaInstallService } from '../pwa/pwa-install.service';
import { landingRedirectGuard } from './landing-redirect.guard';

function run(host: HostKind, runningInstalled: boolean, queryParams: Record<string, string> = {}, fragment: string | null = null): string | boolean {
  TestBed.configureTestingModule({
    providers: [
      { provide: PlatformService, useValue: { hostKind: host, isDesktop: () => host === 'desktop' } },
      { provide: PwaInstallService, useValue: { runningInstalled } },
    ],
  });
  const route = { queryParams, fragment } as unknown as ActivatedRouteSnapshot;
  const result = TestBed.runInInjectionContext(() => landingRedirectGuard(route, {} as RouterStateSnapshot)) as boolean | UrlTree;
  return result instanceof UrlTree ? TestBed.inject(Router).serializeUrl(result) : result;
}

describe('landingRedirectGuard', () => {
  it('shows the landing page in a normal browser tab on the public web build', () => {
    expect(run('web-standalone', false)).toBe(true);
  });

  it('sends the desktop app, the Hub web build and an installed PWA to /app', () => {
    expect(run('desktop', false)).toBe('/app');
    TestBed.resetTestingModule();
    expect(run('hub-web', false)).toBe('/app');
    TestBed.resetTestingModule();
    expect(run('web-standalone', true)).toBe('/app');
  });

  it('keeps the query string and fragment', () => {
    expect(run('desktop', false, { x: '1' }, 'y')).toBe('/app?x=1#y');
  });
});
