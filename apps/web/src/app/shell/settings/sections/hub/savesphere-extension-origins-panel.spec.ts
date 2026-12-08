import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { HubAdminError } from '../../../../core/hub/hub-admin.port';
import { HUB_ADMIN } from '../../../../core/hub/hub-admin.token';
import { fakeHubAdmin, settle, typeInto } from '../../../hub/fake-hub-admin.spec-helper';
import { SaveSphereExtensionOriginsPanel } from './savesphere-extension-origins-panel';

const A = `chrome-extension://${'a'.repeat(32)}`;
const B = 'moz-extension://0a1b2c3d-0000-4000-8000-0123456789ab';
const byId = (el: HTMLElement, id: string): HTMLElement | null => el.querySelector(`[data-testid="${id}"]`);

async function setup(origins: string[] = [A]) {
  const admin = Object.assign(fakeHubAdmin(), {
    getIngestOrigins: vi.fn(async () => ({ origins })),
    setIngestOrigins: vi.fn(async (next: readonly string[]) => ({ origins: [...next] })),
  });
  TestBed.configureTestingModule({ providers: [{ provide: HUB_ADMIN, useValue: admin }] });
  const fixture = TestBed.createComponent(SaveSphereExtensionOriginsPanel);
  const el = fixture.nativeElement as HTMLElement;
  await settle(fixture);
  return { fixture, el, admin };
}
const type = (fixture: { detectChanges(): void }, el: HTMLElement, value: string): void => {
  typeInto(el, '[data-testid="origin-input"]', value);
  fixture.detectChanges();
};
const rows = (el: HTMLElement): string[] => Array.from(el.querySelectorAll('[data-testid="origin-row"] code')).map((c) => c.textContent?.trim() ?? '');

describe('Extension origins panel', () => {
  it('lists the saved origins and writes nothing on its own', async () => {
    const { el, admin } = await setup([A, B]);
    expect(rows(el)).toEqual([A, B]);
    expect(admin.setIngestOrigins).not.toHaveBeenCalled();
    expect((byId(el, 'origins-save') as HTMLButtonElement).disabled).toBe(true);
  });

  it('says so for an empty list', async () => {
    const { el } = await setup([]);
    expect(byId(el, 'origins-empty')).not.toBeNull();
  });

  it('adds a valid origin to the draft only, then Save replaces the list on the Hub once', async () => {
    const { fixture, el, admin } = await setup([A]);
    type(fixture, el, B.toUpperCase());
    (byId(el, 'origin-add') as HTMLButtonElement).click();
    await settle(fixture);
    expect(rows(el)).toEqual([A, B]);
    expect(admin.setIngestOrigins).not.toHaveBeenCalled();
    expect(byId(el, 'origins-dirty')).not.toBeNull();
    (byId(el, 'origins-save') as HTMLButtonElement).click();
    await settle(fixture);
    expect(admin.setIngestOrigins).toHaveBeenCalledExactlyOnceWith([A, B]);
    expect(byId(el, 'origins-dirty')).toBeNull();
    expect(byId(el, 'origins-notice')).not.toBeNull();
  });

  it('refuses a wildcard, a web origin, a path and a duplicate with a message and does not add them', async () => {
    const { fixture, el } = await setup([A]);
    for (const bad of ['chrome-extension://*', 'https://example.com', `${A}/popup.html`]) {
      type(fixture, el, bad);
      (byId(el, 'origin-add') as HTMLButtonElement).click();
      await settle(fixture);
      expect(byId(el, 'origin-problem')?.textContent).toContain('exactly');
    }
    type(fixture, el, A);
    (byId(el, 'origin-add') as HTMLButtonElement).click();
    await settle(fixture);
    expect(byId(el, 'origin-problem')?.textContent).toContain('already');
    expect(rows(el)).toEqual([A]);
  });

  it('stops at 25 origins', async () => {
    const many = Array.from({ length: 25 }, (_, i) => `chrome-extension://${String.fromCharCode(97 + (i % 16)).repeat(31)}${String.fromCharCode(97 + Math.floor(i / 16))}`);
    const { fixture, el } = await setup(many);
    type(fixture, el, B);
    (byId(el, 'origin-add') as HTMLButtonElement).click();
    await settle(fixture);
    expect(byId(el, 'origin-problem')?.textContent).toContain('25');
    expect(rows(el)).toHaveLength(25);
  });

  it('Remove and Discard changes work on the draft; nothing is sent until Save', async () => {
    const { fixture, el, admin } = await setup([A, B]);
    (el.querySelector('[data-testid="origin-remove"]') as HTMLButtonElement).click();
    await settle(fixture);
    expect(rows(el)).toEqual([B]);
    (byId(el, 'origins-discard') as HTMLButtonElement).click();
    await settle(fixture);
    expect(rows(el)).toEqual([A, B]);
    expect(admin.setIngestOrigins).not.toHaveBeenCalled();
  });

  it('a cancelled password prompt keeps the draft, saves nothing and says so', async () => {
    const { fixture, el, admin } = await setup([A]);
    admin.setIngestOrigins.mockRejectedValueOnce(new HubAdminError('step-up-required', 'cancelled'));
    type(fixture, el, B);
    (byId(el, 'origin-add') as HTMLButtonElement).click();
    await settle(fixture);
    (byId(el, 'origins-save') as HTMLButtonElement).click();
    await settle(fixture);
    expect(byId(el, 'origins-error')?.textContent).toContain('needs your password');
    expect(rows(el)).toEqual([A, B]);
    expect(byId(el, 'origins-dirty')).not.toBeNull();
  });
});
