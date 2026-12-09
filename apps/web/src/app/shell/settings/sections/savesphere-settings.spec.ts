import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';
import { HUB_ADMIN } from '../../../core/hub/hub-admin.token';
import { PlatformService } from '../../../core/platform/platform.service';
import { PLATFORM_BRIDGE } from '../../../core/platform/platform-bridge.adapter';
import { fakeMirrorBridge } from '../../../core/savesphere/mirror/savesphere-mirror.spec-helper';
import { fakeHubAdmin, settle } from '../../hub/fake-hub-admin.spec-helper';
import { SaveSphereSettings } from './savesphere-settings';

async function render(hostKind: 'desktop' | 'hub-web', bridge?: unknown) {
  localStorage.clear();
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({ providers: [{ provide: HUB_ADMIN, useValue: fakeHubAdmin() }, { provide: PLATFORM_BRIDGE, useValue: { get: () => bridge } }, { provide: PlatformService, useValue: { hostKind, isDesktop: () => hostKind === 'desktop' } }] });
  const fixture = TestBed.createComponent(SaveSphereSettings);
  await settle(fixture);
  return fixture.nativeElement as HTMLElement;
}

describe('Settings > SaveSphere', () => {
  it('shows the per-device Work device switch first on the Hub-served web build, next to the owner gate', async () => {
    const el = await render('hub-web');
    expect(el.querySelector('[data-testid="work-device"]')).not.toBeNull();
    expect(el.querySelector('app-owner-gate')).not.toBeNull();
  });

  it('shows only the Work device switch on the desktop: no owner gate and no Hub panels', async () => {
    const el = await render('desktop');
    expect(el.querySelector('[data-testid="work-device"]')).not.toBeNull();
    expect(el.querySelector('app-owner-gate')).toBeNull();
    expect(el.querySelector('[data-testid="gmail"]')).toBeNull();
    expect(el.querySelector('[data-testid="microsoft"]')).toBeNull();
    expect(el.querySelector('[data-testid="imap"]')).toBeNull();
  });

  it('shows the Markdown mirror card on a desktop whose bridge has it, and nothing of it without', async () => {
    const withBridge = await render('desktop', { fs: { pickDirectory: async () => ({ canceled: true }) }, savesphereMirror: fakeMirrorBridge() });
    expect(withBridge.querySelector('[data-testid="mirror"]')).not.toBeNull();
    expect((await render('desktop')).querySelector('[data-testid="mirror"]')).toBeNull();
    expect((await render('hub-web', { fs: {}, savesphereMirror: fakeMirrorBridge() })).querySelector('[data-testid="mirror"]')).toBeNull();
  });
});
