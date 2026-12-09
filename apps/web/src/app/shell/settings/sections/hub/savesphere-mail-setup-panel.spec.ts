import { TestBed } from '@angular/core/testing';
import type { ComponentFixture } from '@angular/core/testing';
import { describe, expect, it, vi } from 'vitest';
import { HubAdminError } from '../../../../core/hub/hub-admin.port';
import { HUB_ADMIN } from '../../../../core/hub/hub-admin.token';
import { fakeHubAdmin, settle } from '../../../hub/fake-hub-admin.spec-helper';
import { SaveSphereMailSetupPanel } from './savesphere-mail-setup-panel';
import { API_TOKEN, allById, byId, deployed, fillAndReview, setInput, setupMail } from './savesphere-mail-panels.spec-helper';

const apply = async (fixture: ComponentFixture<SaveSphereMailSetupPanel>, el: HTMLElement): Promise<void> => {
  (byId(el, 'mail-deploy-apply') as HTMLButtonElement).click();
  await settle(fixture);
};

describe('Mail setup panel', () => {
  it('lists the exact permissions, the Cloudflare disclosure and the one-time dashboard step', async () => {
    const { el } = await setupMail();
    expect(allById(el, 'mail-permission').map((li) => li.textContent?.replace(/\s+/g, ' ').trim())).toEqual([
      'Account: Workers Scripts: Write', 'Zone: Email Routing Rules: Write', 'Zone: Zone: Read', 'Zone: Zone Settings: Read',
    ]);
    expect(byId(el, 'mail-disclosure')?.textContent).toContain('Cloudflare handles your mail in transit');
    expect(byId(el, 'mail-one-time-step')?.textContent).toContain('enable it');
  });

  it('uses a password-type token field with autocomplete off, and does not pre-fill a non-https page origin', async () => {
    const { el } = await setupMail();
    const token = byId(el, 'mail-api-token') as HTMLInputElement;
    expect(token.type).toBe('password');
    expect(token.getAttribute('autocomplete')).toBe('off');
    expect((byId(el, 'mail-hub-url') as HTMLInputElement).value).toBe('');
  });

  it('keeps Review disabled until the domain, Hub address and token are valid', async () => {
    const { fixture, el } = await setupMail();
    const review = byId(el, 'mail-review') as HTMLButtonElement;
    expect(review.disabled).toBe(true);
    setInput(el, 'mail-domain', 'example.com');
    setInput(el, 'mail-hub-url', 'http://hub.example.com');
    setInput(el, 'mail-api-token', API_TOKEN);
    fixture.detectChanges();
    expect(review.disabled).toBe(true);
    expect(byId(el, 'mail-hub-url-problem')?.textContent).toContain('https://');
    setInput(el, 'mail-hub-url', 'https://hub.example.com');
    fixture.detectChanges();
    expect(review.disabled).toBe(false);
    setInput(el, 'mail-api-token', 'short');
    fixture.detectChanges();
    expect(review.disabled).toBe(true);
    expect(byId(el, 'mail-token-problem')).not.toBeNull();
  });

  it('renders the per-step result as a checklist after a successful setup', async () => {
    const { fixture, el, admin } = await setupMail({ deployMailWorker: vi.fn(async () => deployed({ rotated: true })) });
    await fillAndReview(fixture, el, API_TOKEN, 'Me@Example.net');
    await apply(fixture, el);
    expect(admin.deployMailWorker).toHaveBeenCalledExactlyOnceWith({ domain: 'example.com', hubUrl: 'https://hub.example.com', forwardTo: 'me@example.net', apiToken: API_TOKEN });
    expect(byId(el, 'mail-deploy-headline')?.textContent).toContain('save@ is set up');
    expect(allById(el, 'mail-deploy-step').map((li) => `${li.dataset['step']}:${li.dataset['outcome']}`)).toEqual(['zone:ok', 'email-routing:ok', 'worker:created', 'secret:ok', 'rule:ok']);
    expect(byId(el, 'mail-deploy-rotated')).not.toBeNull();
    expect(byId(el, 'mail-preview')).toBeNull();
    expect(byId(el, 'mail-deploy-status')?.getAttribute('aria-live')).toBe('polite');
  });

  it('shows email-routing-off with the instruction to enable it', async () => {
    const steps = ['zone', 'email-routing', 'worker', 'secret', 'rule'].map((step, i) => ({ step, outcome: i === 0 ? 'ok' : i === 1 ? 'failed' : 'skipped' }));
    const { fixture, el } = await setupMail({ deployMailWorker: vi.fn(async () => deployed({ result: 'email-routing-off', steps: steps as never })) });
    await fillAndReview(fixture, el);
    await apply(fixture, el);
    expect(byId(el, 'mail-deploy-headline')?.textContent).toContain('Email Routing is not turned on');
    expect(byId(el, 'mail-deploy-instruction')?.textContent).toContain('Enable Email Routing once in the Cloudflare dashboard');
    expect(allById(el, 'mail-deploy-step').map((li) => li.dataset['outcome'])).toEqual(['ok', 'failed', 'skipped', 'skipped', 'skipped']);
  });

  it('words a cancelled password prompt, keeps nothing and asks for the token again', async () => {
    const { fixture, el, admin } = await setupMail();
    admin.deployMailWorker.mockRejectedValueOnce(new HubAdminError('step-up-required', 'x'));
    await fillAndReview(fixture, el);
    await apply(fixture, el);
    expect(byId(el, 'mail-deploy-error')?.textContent).toContain('needs your password');
    expect((byId(el, 'mail-api-token') as HTMLInputElement).value).toBe('');
    expect((byId(el, 'mail-review') as HTMLButtonElement).disabled).toBe(true);
    expect(byId(el, 'mail-deploy-result')).toBeNull();
  });
});

describe('Mail setup panel: the API token is never retained', () => {
  const scan = (haystack: string, label: string): void => { expect(haystack, label).not.toContain(API_TOKEN); };

  async function run(outcome: 'ok' | 'rejected' | 'network') {
    const { fixture, el, admin } = await setupMail();
    if (outcome === 'rejected') admin.deployMailWorker.mockRejectedValueOnce(new HubAdminError('bad-request', 'x'));
    if (outcome === 'network') admin.deployMailWorker.mockRejectedValueOnce(new HubAdminError('network', 'x'));
    await fillAndReview(fixture, el);
    // While the preview shows, the token is only in the input and nowhere in the page text.
    scan(el.textContent ?? '', 'preview text');
    expect((byId(el, 'mail-api-token') as HTMLInputElement).readOnly).toBe(true);
    await apply(fixture, el);
    return { fixture, el, admin };
  }

  it.each(['ok', 'rejected', 'network'] as const)('clears the field and holds it in no signal, text, storage or address after %s', async (outcome) => {
    const { fixture, el, admin } = await run(outcome);
    expect((byId(el, 'mail-api-token') as HTMLInputElement).value).toBe('');
    scan(el.innerHTML, 'rendered html');
    scan(el.textContent ?? '', 'rendered text');
    // Every signal on the component instance, called and serialised.
    const instance = fixture.componentInstance as unknown as Record<string, unknown>;
    for (const [key, value] of Object.entries(instance)) {
      const shown = typeof value === 'function' && 'set' in value ? JSON.stringify((value as unknown as () => unknown)()) : JSON.stringify(value) ?? '';
      scan(shown ?? '', `property ${key}`);
    }
    for (const store of [localStorage, sessionStorage]) scan(JSON.stringify({ ...store }), 'web storage');
    scan(globalThis.location.href, 'address');
    // The token went to the deploy call exactly once and nowhere else on the port.
    expect(admin.deployMailWorker).toHaveBeenCalledTimes(1);
    expect(admin.deployMailWorker.mock.calls[0]?.[0]).toMatchObject({ apiToken: API_TOKEN });
    for (const name of ['getMailSettings', 'getMailAllowlist', 'setMailAllowlist'] as const) expect(JSON.stringify(admin[name].mock.calls)).not.toContain(API_TOKEN);
  });

  it('does not log the token', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) => vi.spyOn(console, method).mockImplementation(() => undefined));
    await run('rejected');
    for (const spy of spies) { scan(JSON.stringify(spy.mock.calls), 'console'); spy.mockRestore(); }
  });
});

describe('Mail setup panel on a host without the mail methods', () => {
  it('renders nothing', async () => {
    TestBed.configureTestingModule({ providers: [{ provide: HUB_ADMIN, useValue: fakeHubAdmin() }] });
    const fixture = TestBed.createComponent(SaveSphereMailSetupPanel);
    await settle(fixture);
    expect(byId(fixture.nativeElement, 'mail-setup')).toBeNull();
  });
});
