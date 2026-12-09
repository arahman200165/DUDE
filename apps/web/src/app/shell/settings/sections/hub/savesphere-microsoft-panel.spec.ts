import { TestBed } from '@angular/core/testing';
import { describe, expect, it, vi } from 'vitest';
import { HubAdminError } from '../../../../core/hub/hub-admin.port';
import { graphConnection } from '../../../../core/savesphere/savesphere-mail-connections.spec-helper';
import { WorkDeviceService } from '../../../../core/savesphere/savesphere-work-device.service';
import { settle } from '../../../hub/fake-hub-admin.spec-helper';
import { SaveSphereMicrosoftPanel } from './savesphere-microsoft-panel';
import { CLIENT_ID, MS_REDIRECT, MS_URL, allById, byId, graphList, provideConnectionsAdmin, setInput } from './savesphere-mail-connections.spec-helper';

async function setup(extra: Record<string, unknown> = {}, workDevice = false) {
  localStorage.clear();
  TestBed.resetTestingModule();
  const admin = provideConnectionsAdmin(extra);
  if (workDevice) TestBed.inject(WorkDeviceService).enabled.set(true);
  const fixture = TestBed.createComponent(SaveSphereMicrosoftPanel);
  const el = fixture.nativeElement as HTMLElement;
  await settle(fixture);
  return { fixture, el, admin };
}
type Fx = { whenStable(): Promise<unknown>; detectChanges(): void };
const click = async (fixture: Fx, el: HTMLElement, id: string): Promise<void> => {
  (byId(el, id) as HTMLButtonElement).click();
  await settle(fixture);
};
const choose = async (fixture: Fx, el: HTMLElement, authority: string): Promise<void> => {
  const radio = byId(el, `microsoft-authority-${authority}`) as HTMLInputElement;
  radio.checked = true;
  radio.dispatchEvent(new Event('change'));
  await settle(fixture);
};
const tick = async (fixture: Fx, el: HTMLElement): Promise<void> => {
  const box = byId(el, 'employer-reminder-ack') as HTMLInputElement;
  box.checked = true;
  box.dispatchEvent(new Event('change'));
  await settle(fixture);
};

describe('Microsoft panel', () => {
  it('renders nothing where the port has no Graph methods', async () => {
    localStorage.clear();
    TestBed.resetTestingModule();
    const admin = provideConnectionsAdmin();
    delete (admin as Partial<typeof admin>).listGraphConnections;
    const fixture = TestBed.createComponent(SaveSphereMicrosoftPanel);
    await settle(fixture);
    expect(byId(fixture.nativeElement, 'microsoft')).toBeNull();
  });

  it('lists a connection with account kind, watch and state as words, and shows the registration and redirect address', async () => {
    const { el, admin } = await setup();
    const row = byId(el, 'microsoft-row') as HTMLElement;
    expect(row.textContent).toContain('a***@contoso.test');
    expect(byId(row, 'microsoft-kind')?.textContent).toBe('Work or school account');
    expect(byId(row, 'microsoft-watch')?.textContent).toContain('Folder: Inbox');
    expect(byId(row, 'connection-state')?.textContent).toContain('Working');
    expect(byId(el, 'microsoft-redirect-uri')?.textContent).toBe(MS_REDIRECT);
    expect(byId(el, 'microsoft-registration')?.textContent).toContain('Mobile and desktop applications');
    expect(admin.startGraphConsent).not.toHaveBeenCalled();
  });

  it('says in plain words when the organisation blocked the app', async () => {
    const { el } = await setup({ listGraphConnections: vi.fn(async () => graphList({ connections: [graphConnection({ state: 'error', lastError: 'admin-consent-required' })] })) });
    const text = byId(el, 'microsoft-row-error')?.textContent ?? '';
    expect(text).toContain('Your organisation blocked this app');
    expect(text).toContain('Forward or copy');
  });

  it('cannot link without a public address and says so', async () => {
    const { el } = await setup({ listGraphConnections: vi.fn(async () => graphList({ connections: [], redirectUri: null })) });
    expect(byId(el, 'microsoft-no-origin')).not.toBeNull();
    expect((byId(el, 'microsoft-link') as HTMLButtonElement).disabled).toBe(true);
  });

  it('needs the client ID, and for a work-capable authority the employer acknowledgement, before it can link', async () => {
    const { fixture, el, admin } = await setup();
    expect((byId(el, 'microsoft-link') as HTMLButtonElement).disabled).toBe(true);
    setInput(el, 'microsoft-client-id', CLIENT_ID);
    fixture.detectChanges();
    expect(byId(el, 'employer-reminder')).not.toBeNull();
    expect((byId(el, 'microsoft-link') as HTMLButtonElement).disabled).toBe(true);
    await tick(fixture, el);
    expect((byId(el, 'microsoft-link') as HTMLButtonElement).disabled).toBe(false);
    expect(admin.startGraphConsent).not.toHaveBeenCalled();
  });

  it('a personal-only link needs no reminder, sends no acknowledgement and offers no Teams, with a plain explanation', async () => {
    const { fixture, el, admin } = await setup();
    await choose(fixture, el, 'consumers');
    setInput(el, 'microsoft-client-id', CLIENT_ID);
    fixture.detectChanges();
    expect(byId(el, 'employer-reminder')).toBeNull();
    expect((byId(el, 'microsoft-link-teams') as HTMLInputElement).disabled).toBe(true);
    expect(byId(el, 'microsoft-link-teams-note')?.textContent).toContain('work or school account');
    await click(fixture, el, 'microsoft-link');
    expect(admin.startGraphConsent).toHaveBeenCalledWith({ clientId: CLIENT_ID, authority: 'consumers' });
  });

  it('a Work device shows the reminder even for a personal-only link', async () => {
    const { fixture, el } = await setup({}, true);
    await choose(fixture, el, 'consumers');
    expect(byId(el, 'employer-reminder')).not.toBeNull();
  });

  it('starts a work consent with the acknowledgement, category and Teams, then shows an https link for a new tab and links when approved', async () => {
    const { fixture, el, admin } = await setup();
    await choose(fixture, el, 'organizations');
    setInput(el, 'microsoft-client-id', CLIENT_ID);
    setInput(el, 'microsoft-link-category', 'Save to SaveSphere');
    const teams = byId(el, 'microsoft-link-teams') as HTMLInputElement;
    expect(teams.disabled).toBe(false);
    teams.checked = true;
    teams.dispatchEvent(new Event('change'));
    await tick(fixture, el);
    await click(fixture, el, 'microsoft-link');
    expect(admin.startGraphConsent).toHaveBeenCalledWith({ clientId: CLIENT_ID, authority: 'organizations', acknowledgedEmployerPolicy: true, category: 'Save to SaveSphere', teams: true });
    const link = byId(el, 'microsoft-consent-link') as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe(MS_URL);
    expect(link.target).toBe('_blank');
    expect(link.rel).toContain('noopener');
    admin.graphConsentStatus.mockResolvedValueOnce({ state: 'authorized', reason: null, connectionId: 'ms2' });
    await click(fixture, el, 'microsoft-consent-check');
    expect(byId(el, 'microsoft-consent')).toBeNull();
    expect(byId(el, 'microsoft-notice')?.textContent).toContain('linked');
  });

  it('words an administrator refusal found while waiting', async () => {
    const { fixture, el, admin } = await setup();
    await choose(fixture, el, 'organizations');
    setInput(el, 'microsoft-client-id', CLIENT_ID);
    await tick(fixture, el);
    await click(fixture, el, 'microsoft-link');
    admin.graphConsentStatus.mockResolvedValueOnce({ state: 'failed', reason: 'admin-consent-required', connectionId: null });
    await click(fixture, el, 'microsoft-consent-check');
    expect(byId(el, 'microsoft-error')?.textContent).toContain('Your organisation blocked this app');
    expect((byId(el, 'microsoft-status') as HTMLElement).getAttribute('aria-live')).toBe('polite');
  });

  it('disables the Teams switch of a personal account with an explanation and turns it on for a work account', async () => {
    const personal = await setup({ listGraphConnections: vi.fn(async () => graphList({ connections: [graphConnection({ accountKind: 'personal', teamsAvailable: false, authority: 'consumers' })] })) });
    expect((byId(personal.el, 'microsoft-teams-toggle') as HTMLInputElement).disabled).toBe(true);
    expect(byId(personal.el, 'microsoft-teams-note')?.textContent).toContain('work or school account');
    const work = await setup();
    const toggle = byId(work.el, 'microsoft-teams-toggle') as HTMLInputElement;
    expect(toggle.disabled).toBe(false);
    toggle.checked = true;
    toggle.dispatchEvent(new Event('change'));
    await settle(work.fixture);
    expect(work.admin.setGraphTeams).toHaveBeenCalledWith('ms1', { enabled: true });
  });

  it('pauses, resumes and polls now', async () => {
    const { fixture, el, admin } = await setup();
    await click(fixture, el, 'microsoft-toggle');
    expect(admin.setGraphEnabled).toHaveBeenCalledWith('ms1', false);
    await click(fixture, el, 'microsoft-poll');
    expect(admin.pollGraphConnection).toHaveBeenCalledWith('ms1');
    expect(byId(el, 'microsoft-notice')?.textContent).toContain('Checked just now');
  });

  it('picks a folder from the mailbox and a category, and refuses an empty watch', async () => {
    const { fixture, el, admin } = await setup();
    await click(fixture, el, 'microsoft-change-watch');
    expect(admin.listGraphFolders).toHaveBeenCalledWith('ms1');
    const select = byId(el, 'microsoft-folder-select') as HTMLSelectElement;
    expect(Array.from(select.options).map((o) => o.textContent?.trim())).toEqual(expect.arrayContaining(['Receipts', 'Inbox']));
    select.value = 'rec-id';
    select.dispatchEvent(new Event('change'));
    setInput(el, 'microsoft-category', ' Keep ');
    await settle(fixture);
    await click(fixture, el, 'microsoft-watch-save');
    expect(admin.setGraphWatch).toHaveBeenCalledWith('ms1', { folderId: 'rec-id', category: 'Keep' });

    await click(fixture, el, 'microsoft-change-watch');
    const again = byId(el, 'microsoft-folder-select') as HTMLSelectElement;
    again.value = '';
    again.dispatchEvent(new Event('change'));
    setInput(el, 'microsoft-category', '');
    await settle(fixture);
    expect((byId(el, 'microsoft-watch-save') as HTMLButtonElement).disabled).toBe(true);
    expect(byId(el, 'microsoft-watch-problem')?.textContent).toContain('category');
  });

  it('still lets the category be set when the folders cannot be listed', async () => {
    const { fixture, el } = await setup({ listGraphFolders: vi.fn(async () => { throw new HubAdminError('network', 'x'); }) });
    await click(fixture, el, 'microsoft-change-watch');
    expect(byId(el, 'microsoft-folders-error')).not.toBeNull();
    expect(byId(el, 'microsoft-category')).not.toBeNull();
  });

  it('words a failed action by its closed code', async () => {
    const { fixture, el } = await setup({ pollGraphConnection: vi.fn(async () => { throw new HubAdminError('network', 'Hub private words'); }) });
    await click(fixture, el, 'microsoft-poll');
    expect(byId(el, 'microsoft-error')?.textContent).toContain('could not be reached');
    expect(el.textContent).not.toContain('Hub private words');
  });

  it('removes only after the preview and says Microsoft has no revoke call', async () => {
    const { fixture, el, admin } = await setup();
    await click(fixture, el, 'microsoft-remove');
    expect(allById(el, 'microsoft-remove-line').map((l) => l.textContent).join(' ')).toContain('no revoke call');
    expect(admin.removeGraphConnection).not.toHaveBeenCalled();
    await click(fixture, el, 'microsoft-remove-apply');
    expect(admin.removeGraphConnection).toHaveBeenCalledWith('ms1');
  });
});
