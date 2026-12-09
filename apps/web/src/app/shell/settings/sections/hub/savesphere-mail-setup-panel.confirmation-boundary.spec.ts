import { describe, expect, it } from 'vitest';
import { MAIL_DEPLOY_ACTION, MAIL_DEPLOY_CONSEQUENCE_CLASS } from '../../../../core/savesphere/savesphere-mail';
import { settle } from '../../../hub/fake-hub-admin.spec-helper';
import { API_TOKEN, byId, fillAndReview, setInput, setupMail } from './savesphere-mail-panels.spec-helper';

/**
 * Destructive-Action Contract for "Set up save@ with Cloudflare" (32-SS3, Milestone 907 part B; PD-192; classes `remote-write` and `secret-management`: it writes a Worker, its secret and a routing rule
 * to the owner's Cloudflare account and mints and revokes an ingest token). Step one, "Review setup", only builds a preview; step two, "Set up save@" inside that preview, is the one gesture that calls
 * the Hub (which also asks for the password). Rendering, typing, reviewing, changing the details and a second click while working never call the deploy.
 */
describe('Mail Worker setup confirmation boundary', () => {
  it('declares its action and consequence classes', () => {
    expect(MAIL_DEPLOY_ACTION).toBe('savesphere.mail-worker-deploy');
    expect([...MAIL_DEPLOY_CONSEQUENCE_CLASS]).toEqual(['remote-write', 'secret-management']);
  });

  it('rendering the panel and typing into it never calls the deploy', async () => {
    const { fixture, el, admin } = await setupMail();
    setInput(el, 'mail-domain', 'example.com');
    setInput(el, 'mail-hub-url', 'https://hub.example.com');
    setInput(el, 'mail-api-token', API_TOKEN);
    fixture.detectChanges();
    expect(admin.deployMailWorker).not.toHaveBeenCalled();
    expect(byId(el, 'mail-preview')).toBeNull();
  });

  it('Review shows what will change and sends nothing', async () => {
    const { fixture, el, admin } = await setupMail();
    await fillAndReview(fixture, el, API_TOKEN, 'me@example.net');
    expect(admin.deployMailWorker).not.toHaveBeenCalled();
    expect(byId(el, 'mail-preview')?.textContent).toContain('save@example.com');
    expect(byId(el, 'mail-preview')?.textContent).toContain('Nothing has been sent yet');
    expect(byId(el, 'mail-preview-forward')?.textContent).toContain('me@example.net');
  });

  it('submitting the form again while the preview shows does not deploy', async () => {
    const { fixture, el, admin } = await setupMail();
    await fillAndReview(fixture, el);
    (byId(el, 'mail-setup-form') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
    await settle(fixture);
    expect(admin.deployMailWorker).not.toHaveBeenCalled();
  });

  it('Change details discards the preview without deploying and keeps the token in the box', async () => {
    const { fixture, el, admin } = await setupMail();
    await fillAndReview(fixture, el);
    (byId(el, 'mail-deploy-cancel') as HTMLButtonElement).click();
    await settle(fixture);
    expect(admin.deployMailWorker).not.toHaveBeenCalled();
    expect(byId(el, 'mail-preview')).toBeNull();
    expect((byId(el, 'mail-domain') as HTMLInputElement).readOnly).toBe(false);
  });

  it('the details are frozen while the preview shows, so what is sent is what was reviewed', async () => {
    const { fixture, el, admin } = await setupMail();
    await fillAndReview(fixture, el);
    expect((byId(el, 'mail-domain') as HTMLInputElement).readOnly).toBe(true);
    expect((byId(el, 'mail-hub-url') as HTMLInputElement).readOnly).toBe(true);
    (byId(el, 'mail-deploy-apply') as HTMLButtonElement).click();
    await settle(fixture);
    expect(admin.deployMailWorker.mock.calls[0]?.[0]).toMatchObject({ domain: 'example.com', hubUrl: 'https://hub.example.com' });
  });

  it('Confirm applies exactly once even when clicked twice', async () => {
    const { fixture, el, admin } = await setupMail();
    await fillAndReview(fixture, el);
    const apply = byId(el, 'mail-deploy-apply') as HTMLButtonElement;
    apply.click();
    apply.click();
    await settle(fixture);
    expect(admin.deployMailWorker).toHaveBeenCalledTimes(1);
  });

  it('a second Confirm needs a new review (and a new token): nothing is replayed', async () => {
    const { fixture, el, admin } = await setupMail();
    await fillAndReview(fixture, el);
    (byId(el, 'mail-deploy-apply') as HTMLButtonElement).click();
    await settle(fixture);
    expect(byId(el, 'mail-deploy-apply')).toBeNull();
    expect((byId(el, 'mail-review') as HTMLButtonElement).disabled).toBe(true);
    expect(admin.deployMailWorker).toHaveBeenCalledTimes(1);
  });
});
