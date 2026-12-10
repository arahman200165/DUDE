import { TestBed } from '@angular/core/testing';
import { ActivatedRouteSnapshot, CanActivateFn, Router, RouterStateSnapshot, UrlTree, convertToParamMap } from '@angular/router';
import { PlatformService } from '../platform/platform.service';
import type { HostKind } from '../platform/host-kind';
import { PwaInstallService } from '../pwa/pwa-install.service';
import { categoryPageGuard, landingRedirectGuard, publicPageGuard } from './landing-redirect.guard';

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

function runGuard(
  guard: CanActivateFn,
  host: HostKind,
  runningInstalled = false,
  params: Record<string, string> = {},
): string | boolean {
  TestBed.configureTestingModule({
    providers: [
      { provide: PlatformService, useValue: { hostKind: host, isDesktop: () => host === 'desktop' } },
      { provide: PwaInstallService, useValue: { runningInstalled } },
    ],
  });
  const route = { queryParams: {}, fragment: null, paramMap: convertToParamMap(params) } as unknown as ActivatedRouteSnapshot;
  const result = TestBed.runInInjectionContext(() => guard(route, {} as RouterStateSnapshot)) as boolean | UrlTree;
  return result instanceof UrlTree ? TestBed.inject(Router).serializeUrl(result) : result;
}

describe('publicPageGuard', () => {
  it('shows the page in a normal browser tab', () => {
    expect(runGuard(publicPageGuard, 'web-standalone')).toBe(true);
  });

  it('sends app hosts to /app', () => {
    expect(runGuard(publicPageGuard, 'desktop')).toBe('/app');
    TestBed.resetTestingModule();
    expect(runGuard(publicPageGuard, 'hub-web')).toBe('/app');
    TestBed.resetTestingModule();
    expect(runGuard(publicPageGuard, 'web-standalone', true)).toBe('/app');
  });
});

describe('categoryPageGuard', () => {
  it('shows a known category in a normal browser tab', () => {
    expect(runGuard(categoryPageGuard, 'web-standalone', false, { category: 'data' })).toBe(true);
  });

  it('sends app hosts to Browse Tools filtered to the category', () => {
    expect(runGuard(categoryPageGuard, 'desktop', false, { category: 'data' })).toBe('/tools?category=data');
    TestBed.resetTestingModule();
    expect(runGuard(categoryPageGuard, 'web-standalone', true, { category: 'data' })).toBe('/tools?category=data');
  });

  it('sends an unknown category to plain Browse Tools', () => {
    expect(runGuard(categoryPageGuard, 'web-standalone', false, { category: 'nope' })).toBe('/tools');
    TestBed.resetTestingModule();
    expect(runGuard(categoryPageGuard, 'desktop', false, { category: 'nope' })).toBe('/tools');
  });
});
