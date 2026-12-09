import { TestBed } from '@angular/core/testing';
import { describe, expect, it, vi } from 'vitest';
import { HubAdminError } from '../../../../core/hub/hub-admin.port';
import { HUB_ADMIN } from '../../../../core/hub/hub-admin.token';
import { fakeHubAdmin, settle } from '../../../hub/fake-hub-admin.spec-helper';
import { SaveSphereMailStatusPanel } from './savesphere-mail-status-panel';
import { allById, byId, mailSettings, provideMailAdmin } from './savesphere-mail-panels.spec-helper';

describe('Mail status panel', () => {
  it('shows the counters and each drop reason in plain words', async () => {
    provideMailAdmin();
    const fixture = TestBed.createComponent(SaveSphereMailStatusPanel);
    const el = fixture.nativeElement as HTMLElement;
    await settle(fixture);
    expect(byId(el, 'mail-accepted')?.textContent?.trim()).toBe('5');
    expect(byId(el, 'mail-duplicates')?.textContent?.trim()).toBe('2');
    expect(byId(el, 'mail-dropped')?.textContent?.trim()).toBe('5');
    const reasons = allById(el, 'mail-reason');
    expect(reasons).toHaveLength(5);
    expect(reasons.find((r) => r.dataset['reason'] === 'sender-not-allowed')?.textContent).toContain('Sender is not on your allowlist');
    expect(reasons.find((r) => r.dataset['reason'] === 'unparseable')?.textContent).toContain('Could not be read as an email');
    expect(byId(el, 'mail-status-empty')).toBeNull();
  });

  it('says no mail has arrived yet for a fresh Hub', async () => {
    provideMailAdmin({ getMailSettings: vi.fn(async () => mailSettings({ accepted: 0, duplicates: 0, dropped: { unauthenticated: 0, 'sender-not-allowed': 0, unparseable: 0, 'too-large': 0, 'no-sender': 0 }, unparseable: 0, lastReceivedAt: null, lastAcceptedAt: null })) });
    const fixture = TestBed.createComponent(SaveSphereMailStatusPanel);
    await settle(fixture);
    expect(byId(fixture.nativeElement, 'mail-status-empty')).not.toBeNull();
  });

  it('refreshes on request and words a failure', async () => {
    const admin = provideMailAdmin();
    const fixture = TestBed.createComponent(SaveSphereMailStatusPanel);
    const el = fixture.nativeElement as HTMLElement;
    await settle(fixture);
    admin.getMailSettings.mockRejectedValueOnce(new HubAdminError('network', 'x'));
    (byId(el, 'mail-status-refresh') as HTMLButtonElement).click();
    await settle(fixture);
    expect(admin.getMailSettings).toHaveBeenCalledTimes(2);
    expect(byId(el, 'mail-status-error')?.textContent).toContain('could not be reached');
  });

  it('renders nothing where the port has no mail methods', async () => {
    TestBed.configureTestingModule({ providers: [{ provide: HUB_ADMIN, useValue: fakeHubAdmin() }] });
    const fixture = TestBed.createComponent(SaveSphereMailStatusPanel);
    await settle(fixture);
    expect(byId(fixture.nativeElement, 'mail-status')).toBeNull();
  });
});
