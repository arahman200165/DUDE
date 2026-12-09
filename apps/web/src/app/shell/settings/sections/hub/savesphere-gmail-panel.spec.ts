import { TestBed } from '@angular/core/testing';
import { describe, expect, it, vi } from 'vitest';
import { HubAdminError } from '../../../../core/hub/hub-admin.port';
import { settle } from '../../../hub/fake-hub-admin.spec-helper';
import { SaveSphereGmailPanel } from './savesphere-gmail-panel';
import { GOOGLE_URL, REDIRECT, allById, byId, gmailList, provideConnectionsAdmin, setInput } from './savesphere-mail-connections.spec-helper';

async function setup(extra: Record<string, unknown> = {}) {
  const admin = provideConnectionsAdmin(extra);
  const fixture = TestBed.createComponent(SaveSphereGmailPanel);
  const el = fixture.nativeElement as HTMLElement;
  await settle(fixture);
  return { fixture, el, admin };
}
const click = async (fixture: { whenStable(): Promise<unknown>; detectChanges(): void }, el: HTMLElement, id: string): Promise<void> => {
  (byId(el, id) as HTMLButtonElement).click();
  await settle(fixture);
};

describe('Gmail panel', () => {
  it('renders nothing where the port has no connection methods', async () => {
    const admin = provideConnectionsAdmin();
    delete (admin as Partial<typeof admin>).listMailConnections;
    const fixture = TestBed.createComponent(SaveSphereGmailPanel);
    await settle(fixture);
    expect(byId(fixture.nativeElement, 'gmail')).toBeNull();
  });

  it('lists a connection with its state as a word, the label and the counts, and changes nothing on its own', async () => {
    const { el, admin } = await setup();
    const row = byId(el, 'gmail-row') as HTMLElement;
    expect(row.textContent).toContain('o***@example.test');
    expect(byId(row, 'gmail-label')?.textContent).toBe('SaveSphere');
    expect(byId(row, 'connection-state')?.textContent).toContain('Working');
    expect(row.textContent).toContain('2 saved');
    expect(admin.startGmailConsent).not.toHaveBeenCalled();
    expect(admin.removeMailConnection).not.toHaveBeenCalled();
  });

  it('shows the exact redirect address to register, the client state and the Testing-status warning', async () => {
    const { el } = await setup();
    expect(byId(el, 'gmail-redirect-uri')?.textContent).toBe(REDIRECT);
    expect(byId(el, 'gmail-client-state')?.textContent).toContain('can be used for Gmail');
    expect(byId(el, 'gmail-testing-note')?.textContent).toContain('Testing');
    expect(byId(el, 'gmail-testing-note')?.textContent).toContain('7 days');
  });

  it('words a closed error and the setup warnings on a connection', async () => {
    const { gmailConnection } = await import('../../../../core/savesphere/savesphere-mail-connections.spec-helper');
    const { el } = await setup({ listMailConnections: vi.fn(async () => gmailList({ connections: [gmailConnection({ state: 'error', lastError: 'api-disabled', warnings: ['unverified-app-screen'] })] })) });
    expect(byId(el, 'gmail-row-error')?.textContent).toContain('Gmail API is not switched on');
    expect(byId(el, 'gmail-row-warning')?.textContent).toContain('unverified app');
  });

  it('cannot link while the Google client is not ready, and says why', async () => {
    const { el } = await setup({ listMailConnections: vi.fn(async () => gmailList({ connections: [], google: { client: 'not-configured', redirectUri: null } })) });
    expect((byId(el, 'gmail-link') as HTMLButtonElement).disabled).toBe(true);
    expect(byId(el, 'gmail-client-state')?.textContent).toContain('not set up');
    expect(byId(el, 'gmail-redirect-uri')).toBeNull();
    expect(byId(el, 'gmail-empty')).not.toBeNull();
  });

  it('starts the consent with the label and offers an https link that opens a new tab, then reports the link when approved', async () => {
    const { fixture, el, admin } = await setup();
    setInput(el, 'gmail-link-label', 'Read later');
    fixture.detectChanges();
    await click(fixture, el, 'gmail-link');
    expect(admin.startGmailConsent).toHaveBeenCalledWith({ labelName: 'Read later' });
    const link = byId(el, 'gmail-consent-link') as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe(GOOGLE_URL);
    expect(link.target).toBe('_blank');
    expect(link.rel).toContain('noopener');
    admin.gmailConsentStatus.mockResolvedValueOnce({ state: 'authorized', reason: null, connectionId: 'gm2' });
    await click(fixture, el, 'gmail-consent-check');
    expect(byId(el, 'gmail-consent')).toBeNull();
    expect(byId(el, 'gmail-notice')?.textContent).toContain('linked');
    expect(admin.listMailConnections.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('words a failed consent and keeps waiting while it is pending', async () => {
    const { fixture, el, admin } = await setup();
    await click(fixture, el, 'gmail-link');
    await click(fixture, el, 'gmail-consent-check');
    expect(byId(el, 'gmail-consent')).not.toBeNull();
    admin.gmailConsentStatus.mockResolvedValueOnce({ state: 'failed', reason: 'declined', connectionId: null });
    await click(fixture, el, 'gmail-consent-check');
    expect(byId(el, 'gmail-consent')).toBeNull();
    expect(byId(el, 'gmail-error')?.textContent).toContain('declined');
  });

  it('refuses a sign-in address that is not https and never offers it', async () => {
    const { fixture, el } = await setup({ startGmailConsent: vi.fn(async () => ({ pendingId: 'a'.repeat(32), authorizationUrl: 'javascript:alert(1)', redirectUri: REDIRECT, expiresAt: '2099-01-01T00:00:00.000Z' })) });
    await click(fixture, el, 'gmail-link');
    expect(byId(el, 'gmail-consent-link')).toBeNull();
    expect(byId(el, 'gmail-error')?.textContent).toContain('not a secure sign-in link');
  });

  it('pauses and resumes, polls now and words the result in the live region', async () => {
    const { fixture, el, admin } = await setup();
    await click(fixture, el, 'gmail-toggle');
    expect(admin.setMailConnectionEnabled).toHaveBeenCalledWith('gm1', false);
    await click(fixture, el, 'gmail-poll');
    expect(admin.pollMailConnection).toHaveBeenCalledWith('gm1');
    expect(byId(el, 'gmail-notice')?.textContent).toContain('Checked just now');
    expect((byId(el, 'gmail-status') as HTMLElement).getAttribute('aria-live')).toBe('polite');
  });

  it('changes the label after validating it', async () => {
    const { fixture, el, admin } = await setup();
    await click(fixture, el, 'gmail-change-label');
    setInput(el, 'gmail-edit-label', '   ');
    fixture.detectChanges();
    expect((byId(el, 'gmail-edit-save') as HTMLButtonElement).disabled).toBe(true);
    expect(byId(el, 'gmail-edit-problem')).not.toBeNull();
    setInput(el, 'gmail-edit-label', ' Work stuff ');
    fixture.detectChanges();
    await click(fixture, el, 'gmail-edit-save');
    expect(admin.setMailConnectionLabel).toHaveBeenCalledWith('gm1', 'Work stuff');
    expect(byId(el, 'gmail-edit-label')).toBeNull();
  });

  it('words a failed action by its closed code, never with the Hub text', async () => {
    const { fixture, el } = await setup({ pollMailConnection: vi.fn(async () => { throw new HubAdminError('step-up-required', 'Hub private words'); }) });
    await click(fixture, el, 'gmail-poll');
    expect(byId(el, 'gmail-error')?.textContent).toContain('password was not confirmed');
    expect(el.textContent).not.toContain('Hub private words');
  });

  it('removes a connection only after the preview, and says when Google could not revoke', async () => {
    const { fixture, el, admin } = await setup({ removeMailConnection: vi.fn(async () => ({ removed: true as const, revoked: false })) });
    await click(fixture, el, 'gmail-remove');
    expect(byId(el, 'gmail-remove-preview')).not.toBeNull();
    expect(allById(el, 'gmail-remove-line').length).toBeGreaterThanOrEqual(3);
    expect(admin.removeMailConnection).not.toHaveBeenCalled();
    await click(fixture, el, 'gmail-remove-apply');
    expect(admin.removeMailConnection).toHaveBeenCalledTimes(1);
    expect(admin.removeMailConnection).toHaveBeenCalledWith('gm1');
    expect(byId(el, 'gmail-notice')?.textContent).toContain('could not be asked to revoke');
  });
});
