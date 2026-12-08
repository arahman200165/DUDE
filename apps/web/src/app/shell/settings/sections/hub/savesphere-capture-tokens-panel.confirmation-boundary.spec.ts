import { HubAdminError } from '../../../../core/hub/hub-admin.port';
import { settle } from '../../../hub/fake-hub-admin.spec-helper';
import { byId, setupTokens } from './savesphere-capture-tokens.spec-helper';

/**
 * Destructive-Action Contract for revoking a capture token (32-SS3, Milestone 900 part B; PD-189; `secret-management` class): "Revoke" only PREVIEWS until the explicit Confirm, which applies once with the
 * single-use token the preview returned. Cancel discards the preview. Rendering the panel, creating a token and "Replace" never revoke anything.
 */
describe('Capture token revoke confirmation boundary', () => {
  it('rendering the panel previews and revokes nothing', async () => {
    const { admin } = await setupTokens();
    expect(admin.revokeIngestTokenPreview).not.toHaveBeenCalled();
    expect(admin.revokeIngestToken).not.toHaveBeenCalled();
  });

  it('Revoke only previews and applies nothing until Confirm', async () => {
    const { fixture, el, admin } = await setupTokens();
    (byId(el, 'token-revoke') as HTMLButtonElement).click();
    await settle(fixture);
    expect(admin.revokeIngestTokenPreview).toHaveBeenCalledExactlyOnceWith('tok1');
    expect(admin.revokeIngestToken).not.toHaveBeenCalled();
    expect(byId(el, 'token-revoke-confirm')?.textContent).toContain('Phone');
    expect(byId(el, 'token-revoke-confirm')?.textContent).toContain('cannot be switched back on');
  });

  it('Confirm applies exactly once with the preview token, then the list reloads', async () => {
    const { fixture, el, admin } = await setupTokens();
    (byId(el, 'token-revoke') as HTMLButtonElement).click();
    await settle(fixture);
    (byId(el, 'token-revoke-apply') as HTMLButtonElement).click();
    byId(el, 'token-revoke-apply')?.dispatchEvent(new MouseEvent('click'));
    await settle(fixture);
    expect(admin.revokeIngestToken).toHaveBeenCalledExactlyOnceWith('tok1', 'revoke-token');
    expect(byId(el, 'token-revoke-confirm')).toBeNull();
    expect(admin.listIngestTokens).toHaveBeenCalledTimes(2);
  });

  it('Cancel discards the preview without applying', async () => {
    const { fixture, el, admin } = await setupTokens();
    (byId(el, 'token-revoke') as HTMLButtonElement).click();
    await settle(fixture);
    (byId(el, 'token-revoke-cancel') as HTMLButtonElement).click();
    await settle(fixture);
    expect(admin.revokeIngestToken).not.toHaveBeenCalled();
    expect(byId(el, 'token-revoke-confirm')).toBeNull();
  });

  it('an expired confirmation is reported and nothing is retried automatically', async () => {
    const { fixture, el, admin } = await setupTokens();
    admin.revokeIngestToken.mockRejectedValueOnce(new HubAdminError('forbidden', 'x'));
    (byId(el, 'token-revoke') as HTMLButtonElement).click();
    await settle(fixture);
    (byId(el, 'token-revoke-apply') as HTMLButtonElement).click();
    await settle(fixture);
    expect(byId(el, 'token-error')?.textContent).toContain('confirmation expired');
    expect(admin.revokeIngestToken).toHaveBeenCalledTimes(1);
  });
});
