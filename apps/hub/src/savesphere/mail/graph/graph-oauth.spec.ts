import { describe, expect, it } from 'vitest';
import { GRAPH_CONSUMER_TENANT_ID } from '@dude-devtools/contracts/hub';
import {
  MICROSOFT_GRAPH_ENDPOINTS, aadstsCodes, accountKindOf, buildGraphAuthorizationUrl, classifyGraphCallbackError, classifyGraphRefusal, exchangeGraphCode, graphScopes, idTokenClaims, readGrantedScopes,
  refreshGraphAccessToken,
} from './graph-oauth.js';
import { FAKE_GRAPH_REFRESH_TOKEN, FAKE_OBJECT_ID, FAKE_WORK_TENANT, FakeGraph } from './fake-graph.js';

describe('graph oauth', () => {
  it('asks only delegated read scopes, Chat.Read only for a work authority that wants Teams', () => {
    expect(graphScopes({ authority: 'consumers', chat: true })).not.toContain('Chat.Read');
    expect(graphScopes({ authority: 'common', chat: true })).not.toContain('Chat.Read');
    expect(graphScopes({ authority: 'organizations', chat: false })).not.toContain('Chat.Read');
    expect(graphScopes({ authority: 'organizations', chat: true })).toContain('Chat.Read');
    for (const scope of graphScopes({ authority: 'organizations', chat: true })) expect(scope).not.toMatch(/Write|Send|ReadWrite|All$/);
  });

  it('builds a PKCE S256 URL on the chosen authority with the account picker', () => {
    const url = new URL(buildGraphAuthorizationUrl({ endpoints: MICROSOFT_GRAPH_ENDPOINTS, authority: 'organizations', clientId: 'c', redirectUri: 'https://h/cb', state: 's', codeVerifier: 'v'.repeat(64), scopes: ['Mail.Read'] }));
    expect(url.origin + url.pathname).toBe('https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('code_challenge')).not.toBe('v'.repeat(64));
    expect(url.searchParams.get('prompt')).toBe('select_account');
    expect(url.searchParams.get('client_secret')).toBeNull();
  });

  it('reads the account kind from the tenant id of the id token (the consumer tenant is personal) and rejects malformed tokens', () => {
    const token = (claims: unknown): string => `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;
    expect(idTokenClaims(token({ tid: FAKE_WORK_TENANT.toUpperCase(), oid: FAKE_OBJECT_ID }))).toEqual({ tenantId: FAKE_WORK_TENANT, objectId: FAKE_OBJECT_ID });
    for (const bad of [undefined, 'x', 'a.b', token({ tid: 'nope', oid: FAKE_OBJECT_ID }), token({ tid: FAKE_WORK_TENANT }), token(null)]) expect(idTokenClaims(bad)).toBeNull();
    expect(accountKindOf(GRAPH_CONSUMER_TENANT_ID)).toBe('personal');
    expect(accountKindOf(GRAPH_CONSUMER_TENANT_ID.toUpperCase())).toBe('personal');
    expect(accountKindOf(FAKE_WORK_TENANT)).toBe('work');
  });

  it('classifies administrator refusals by AADSTS code, in the body and in the callback', () => {
    expect(aadstsCodes({ codes: [65001], description: 'AADSTS90094: x AADSTS53003' }).sort()).toEqual([53003, 65001, 90094]);
    for (const code of [65001, 90094, 90095, 53003, 500011, 650051, 65002]) expect(classifyGraphRefusal({ error: 'invalid_grant', error_codes: [code] })).toBe('admin-consent-required');
    expect(classifyGraphRefusal({ error: 'invalid_client', error_description: 'AADSTS7000218: confidential' })).toBe('client-not-public');
    expect(classifyGraphRefusal({ error: 'invalid_request', error_description: 'AADSTS700016: no app' })).toBe('client-unknown');
    expect(classifyGraphRefusal({ error: 'weird' })).toBe('unknown');
    expect(classifyGraphCallbackError({ error: 'access_denied', description: 'AADSTS65001: consent' })).toBe('admin-consent-required');
    expect(classifyGraphCallbackError({ error: 'access_denied', description: undefined })).toBe('declined');
    expect(classifyGraphCallbackError({ error: 'server_error', description: undefined })).toBe('provider-error');
  });

  it('accepts only the read-only granted scopes and needs Mail.Read', () => {
    expect(readGrantedScopes('Mail.Read User.Read openid offline_access')).toEqual({ ok: true, chat: false });
    expect(readGrantedScopes('https://graph.microsoft.com/Mail.Read https://graph.microsoft.com/Chat.Read')).toEqual({ ok: true, chat: true });
    expect(readGrantedScopes('Mail.Read Mail.ReadWrite').ok).toBe(false);
    expect(readGrantedScopes('User.Read').ok).toBe(false);
  });

  it('exchanges a code as a public client and refreshes with rotation, never sending a secret', async () => {
    const graph = new FakeGraph();
    const exchanged = await exchangeGraphCode({
      fetch: graph.fetch, endpoints: MICROSOFT_GRAPH_ENDPOINTS, authority: 'organizations', clientId: 'c', redirectUri: 'https://h/cb', code: 'code-ok', codeVerifier: 'v'.repeat(64), scopes: ['Mail.Read', 'Chat.Read'],
    });
    expect(exchanged).toMatchObject({ status: 'ok', refreshToken: FAKE_GRAPH_REFRESH_TOKEN, claims: { tenantId: FAKE_WORK_TENANT }, chat: true });
    expect(graph.requests[0]!.body).not.toContain('client_secret');
    const refreshed = await refreshGraphAccessToken({ fetch: graph.fetch, endpoints: MICROSOFT_GRAPH_ENDPOINTS, authority: 'organizations', clientId: 'c', refreshToken: FAKE_GRAPH_REFRESH_TOKEN });
    expect(refreshed).toMatchObject({ status: 'ok' });
    expect((refreshed as { refreshToken?: string }).refreshToken).not.toBe(FAKE_GRAPH_REFRESH_TOKEN);
    // The spent token no longer works (rotation): a closed `revoked`.
    expect(await refreshGraphAccessToken({ fetch: graph.fetch, endpoints: MICROSOFT_GRAPH_ENDPOINTS, authority: 'organizations', clientId: 'c', refreshToken: FAKE_GRAPH_REFRESH_TOKEN })).toEqual({ status: 'revoked' });
  });

  it('keeps a Microsoft failure text out of every result', async () => {
    const graph = new FakeGraph();
    graph.exchangeRefusal = { error: 'invalid_grant', codes: [65001], description: 'AADSTS65001: SECRET-TEXT owner@example.test' };
    const result = await exchangeGraphCode({ fetch: graph.fetch, endpoints: MICROSOFT_GRAPH_ENDPOINTS, authority: 'organizations', clientId: 'c', redirectUri: 'https://h/cb', code: 'code-ok', codeVerifier: 'v'.repeat(64), scopes: ['Mail.Read'] });
    expect(result).toEqual({ status: 'rejected', error: 'admin-consent-required' });
    graph.failures.set('/organizations/oauth2/v2.0/token', [{ status: 503 }]);
    expect(await exchangeGraphCode({ fetch: graph.fetch, endpoints: MICROSOFT_GRAPH_ENDPOINTS, authority: 'organizations', clientId: 'c', redirectUri: 'https://h/cb', code: 'x', codeVerifier: 'v', scopes: [] })).toEqual({ status: 'unreachable' });
  });
});
