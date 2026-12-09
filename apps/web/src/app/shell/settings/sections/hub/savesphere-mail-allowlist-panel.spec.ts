import { TestBed } from '@angular/core/testing';
import { describe, expect, it, vi } from 'vitest';
import { HubAdminError } from '../../../../core/hub/hub-admin.port';
import { HUB_ADMIN } from '../../../../core/hub/hub-admin.token';
import { fakeHubAdmin, settle } from '../../../hub/fake-hub-admin.spec-helper';
import { SaveSphereMailAllowlistPanel } from './savesphere-mail-allowlist-panel';
import { allById, byId, provideMailAdmin, setInput } from './savesphere-mail-panels.spec-helper';

async function setup(entries: string[] = ['@example.org', 'alice@example.com']) {
  const admin = provideMailAdmin({ getMailAllowlist: vi.fn(async () => ({ entries, updatedAt: null })) });
  const fixture = TestBed.createComponent(SaveSphereMailAllowlistPanel);
  const el = fixture.nativeElement as HTMLElement;
  await settle(fixture);
  return { fixture, el, admin };
}
const rows = (el: HTMLElement): string[] => allById(el, 'allowlist-row').map((row) => row.querySelector('code')?.textContent?.trim() ?? '');
const type = (fixture: { detectChanges(): void }, el: HTMLElement, value: string): void => { setInput(el, 'allowlist-input', value); fixture.detectChanges(); };

describe('Mail allowlist panel', () => {
  it('lists the saved entries and writes nothing on its own', async () => {
    const { el, admin } = await setup();
    expect(rows(el)).toEqual(['@example.org', 'alice@example.com']);
    expect(admin.setMailAllowlist).not.toHaveBeenCalled();
    expect((byId(el, 'allowlist-save') as HTMLButtonElement).disabled).toBe(true);
    expect(byId(el, 'allowlist-empty-banner')).toBeNull();
  });

  it('shows the banner that no mail is accepted when the saved list is empty', async () => {
    const { el } = await setup([]);
    expect(byId(el, 'allowlist-empty-banner')?.textContent).toContain('No mail is accepted until at least one sender is allowed');
  });

  it('adds a normalised entry to the draft only, then Save replaces the list on the Hub once', async () => {
    const { fixture, el, admin } = await setup();
    type(fixture, el, '  Bob@Example.NET ');
    (byId(el, 'allowlist-add') as HTMLButtonElement).click();
    await settle(fixture);
    expect(rows(el)).toEqual(['@example.org', 'alice@example.com', 'bob@example.net']);
    expect(admin.setMailAllowlist).not.toHaveBeenCalled();
    expect(byId(el, 'allowlist-dirty')).not.toBeNull();
    (byId(el, 'allowlist-save') as HTMLButtonElement).click();
    await settle(fixture);
    expect(admin.setMailAllowlist).toHaveBeenCalledExactlyOnceWith(['@example.org', 'alice@example.com', 'bob@example.net']);
    expect(byId(el, 'allowlist-notice')?.textContent).toContain('Saved');
    expect(byId(el, 'allowlist-dirty')).toBeNull();
  });

  it('refuses a wildcard, a malformed value and a duplicate with a message, and adds nothing', async () => {
    const { fixture, el } = await setup();
    for (const [value, text] of [['*@example.com', 'not valid'], ['alice', 'not valid'], ['ALICE@example.com', 'already on the list']] as const) {
      type(fixture, el, value);
      (byId(el, 'allowlist-add') as HTMLButtonElement).click();
      await settle(fixture);
      expect(byId(el, 'allowlist-problem')?.textContent).toContain(text);
    }
    expect(rows(el)).toEqual(['@example.org', 'alice@example.com']);
  });

  it('Remove and Discard work on the draft; emptying it warns before saving', async () => {
    const { fixture, el, admin } = await setup(['alice@example.com']);
    (byId(el, 'allowlist-remove') as HTMLButtonElement).click();
    await settle(fixture);
    expect(rows(el)).toEqual([]);
    expect(byId(el, 'allowlist-empty-draft')?.textContent).toContain('stops all mail');
    (byId(el, 'allowlist-discard') as HTMLButtonElement).click();
    await settle(fixture);
    expect(rows(el)).toEqual(['alice@example.com']);
    expect(admin.setMailAllowlist).not.toHaveBeenCalled();
  });

  it('words a cancelled password prompt and keeps the draft', async () => {
    const { fixture, el, admin } = await setup();
    admin.setMailAllowlist.mockRejectedValueOnce(new HubAdminError('step-up-required', 'x'));
    type(fixture, el, 'bob@example.net');
    (byId(el, 'allowlist-add') as HTMLButtonElement).click();
    await settle(fixture);
    (byId(el, 'allowlist-save') as HTMLButtonElement).click();
    await settle(fixture);
    expect(byId(el, 'allowlist-error')?.textContent).toContain('needs your password');
    expect(rows(el)).toContain('bob@example.net');
    expect(byId(el, 'allowlist-dirty')).not.toBeNull();
  });

  it('renders nothing where the port has no mail methods', async () => {
    TestBed.configureTestingModule({ providers: [{ provide: HUB_ADMIN, useValue: fakeHubAdmin() }] });
    const fixture = TestBed.createComponent(SaveSphereMailAllowlistPanel);
    await settle(fixture);
    expect(byId(fixture.nativeElement, 'mail-allowlist')).toBeNull();
  });
});
