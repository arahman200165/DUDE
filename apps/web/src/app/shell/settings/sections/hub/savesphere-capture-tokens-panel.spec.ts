import { SECRET, byId, setupTokens, token } from './savesphere-capture-tokens.spec-helper';
import { settle, typeInto } from '../../../hub/fake-hub-admin.spec-helper';
import { HubAdminError } from '../../../../core/hub/hub-admin.port';

describe('Capture tokens panel', () => {
  it('lists tokens with scope chips and state', async () => {
    const { el } = await setupTokens([token({ scopes: ['ingest:capture', 'ingest:upload'] }), token({ id: 't2', label: 'Old', state: 'revoked', scopes: ['ingest:ping'] })]);
    const rows = Array.from(el.querySelectorAll('[data-testid="token-row"]'));
    expect(rows).toHaveLength(2);
    expect(Array.from(rows[0]!.querySelectorAll('[data-testid="token-scope"]')).map((chip) => chip.textContent?.trim())).toEqual(['Capture', 'Upload']);
    expect(rows[1]!.textContent).toContain('revoked');
    expect(rows[1]!.textContent).toContain('Ping');
    // A revoked token has no actions.
    expect(rows[1]!.querySelector('[data-testid="token-revoke"]')).toBeNull();
  });

  it('creating needs a name and a scope, sends the chosen scopes and shows the secret once with a placeholder-only example', async () => {
    const { fixture, el, admin } = await setupTokens([]);
    const create = byId(el, 'token-create') as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    typeInto(el, '[data-testid="token-name"]', 'Shortcut');
    (byId(el, 'token-scope-ingest:upload') as HTMLInputElement).click();
    await settle(fixture);
    expect((byId(el, 'token-create') as HTMLButtonElement).disabled).toBe(false);
    (byId(el, 'token-create') as HTMLButtonElement).click();
    await settle(fixture);
    expect(admin.createIngestToken).toHaveBeenCalledExactlyOnceWith({ label: 'Shortcut', scopes: ['ingest:capture', 'ingest:upload'], expiresInDays: 90 });
    expect(byId(el, 'token-secret-value')?.textContent).toBe(SECRET);
    // The examples never contain the real secret.
    expect(byId(el, 'example-curl')?.textContent).not.toContain(SECRET);
    expect(byId(el, 'example-curl')?.textContent).toContain('<YOUR_INGEST_TOKEN>');
    expect(byId(el, 'example-powershell')?.textContent).not.toContain(SECRET);
    // Dismissing drops the secret from the page for good.
    (byId(el, 'token-secret-dismiss') as HTMLButtonElement).click();
    await settle(fixture);
    expect(byId(el, 'token-secret')).toBeNull();
    expect(el.textContent).not.toContain(SECRET);
  });

  it('a capture-only token cannot be created without a scope', async () => {
    const { fixture, el, admin } = await setupTokens([]);
    typeInto(el, '[data-testid="token-name"]', 'X');
    (byId(el, 'token-scope-ingest:capture') as HTMLInputElement).click();
    await settle(fixture);
    expect(byId(el, 'token-form-problem')?.textContent).toMatch(/scope/);
    expect((byId(el, 'token-create') as HTMLButtonElement).disabled).toBe(true);
    expect(admin.createIngestToken).not.toHaveBeenCalled();
  });

  it('a cancelled password prompt creates nothing and says why', async () => {
    const { fixture, el, admin } = await setupTokens([]);
    admin.createIngestToken.mockRejectedValueOnce(new HubAdminError('step-up-required', 'cancelled'));
    typeInto(el, '[data-testid="token-name"]', 'X');
    await settle(fixture);
    (byId(el, 'token-create') as HTMLButtonElement).click();
    await settle(fixture);
    expect(byId(el, 'token-error')?.textContent).toContain('needs your password');
    expect(byId(el, 'token-secret')).toBeNull();
  });

  it('Replace pre-fills the form from the token and creates nothing by itself', async () => {
    const { fixture, el, admin } = await setupTokens([token({ scopes: ['ingest:upload'] })]);
    (byId(el, 'token-replace') as HTMLButtonElement).click();
    await settle(fixture);
    expect((byId(el, 'token-name') as HTMLInputElement).value).toBe('Phone');
    expect((byId(el, 'token-scope-ingest:upload') as HTMLInputElement).checked).toBe(true);
    expect((byId(el, 'token-scope-ingest:capture') as HTMLInputElement).checked).toBe(false);
    expect(admin.createIngestToken).not.toHaveBeenCalled();
    expect(admin.revokeIngestToken).not.toHaveBeenCalled();
  });

  it('shows the bookmarklet and Tasker notes and copy-paste examples', async () => {
    const { el } = await setupTokens([]);
    expect(byId(el, 'example-curl')?.textContent).toContain('/api/v1/ingest/captures');
    expect(byId(el, 'example-bookmarklet')?.textContent).toContain('no token');
    expect(byId(el, 'example-tasker')?.textContent).toContain('Tasker');
  });
});
