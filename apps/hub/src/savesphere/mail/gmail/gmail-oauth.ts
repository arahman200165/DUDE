import { GMAIL_READONLY_SCOPE } from '@dude-devtools/contracts/hub';
import { codeChallengeS256 } from '../../../auth/oidc/pkce.js';
import { refreshDriveAccessToken, revokeDriveToken } from '../../../hub/drive-oauth.js';
import type { DriveTokenRefresh } from '../../../hub/drive-oauth.js';
import { postForm } from '../../../hub/oauth-http.js';
import type { OAuthFetch } from '../../../hub/oauth-http.js';

/**
 * Google OAuth for the Gmail connector (32-SS3, Milestone 907, PD-192): authorization code with PKCE (S256) against the OWNER'S OWN OAuth client (the one Google sign-in uses), requesting ONLY the
 * `gmail.readonly` scope as an INCREMENTAL consent for this one account (no `include_granted_scopes`, so Google grants exactly this scope and nothing else). Same rules as the Drive consent
 * (`hub/drive-oauth.ts`, whose token refresh and revocation this reuses: they are provider-generic Google calls): every result is a value with a closed code, the provider's text, the code, the
 * verifier, the client secret and the tokens never leave these functions in a message, redirects are never followed and the endpoints are fixed constants (the object is a spec seam no
 * configuration can reach).
 */
export interface GmailEndpoints {
  authUrl: string;
  tokenUrl: string;
  revokeUrl: string;
  /** `https://gmail.googleapis.com/gmail/v1/users/me`: the one place the connector reads from. */
  apiBase: string;
}

export const GOOGLE_GMAIL_ENDPOINTS: GmailEndpoints = {
  authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  revokeUrl: 'https://oauth2.googleapis.com/revoke',
  apiBase: 'https://gmail.googleapis.com/gmail/v1/users/me',
};

export type GmailFetch = OAuthFetch;

const OAUTH_ERRORS = ['invalid_request', 'invalid_client', 'invalid_grant', 'unauthorized_client', 'unsupported_grant_type', 'invalid_scope', 'access_denied'] as const;
export type GmailOAuthError = (typeof OAUTH_ERRORS)[number] | 'unknown';
const errorName = (json: Record<string, unknown> | undefined): GmailOAuthError => {
  const name = json?.['error'];
  return (OAUTH_ERRORS as readonly unknown[]).includes(name) ? (name as GmailOAuthError) : 'unknown';
};

/** The consent URL the owner opens. `access_type=offline` and `prompt=consent` make Google issue a refresh token; `login_hint` is deliberately not sent. */
export function buildGmailAuthorizationUrl(input: { endpoints: Pick<GmailEndpoints, 'authUrl'>; clientId: string; redirectUri: string; state: string; codeVerifier: string }): string {
  const url = new URL(input.endpoints.authUrl);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', input.clientId);
  url.searchParams.set('redirect_uri', input.redirectUri);
  url.searchParams.set('scope', GMAIL_READONLY_SCOPE);
  url.searchParams.set('state', input.state);
  url.searchParams.set('code_challenge', codeChallengeS256(input.codeVerifier));
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'consent');
  return url.toString();
}

export type GmailCodeExchange =
  | { status: 'ok'; refreshToken: string; accessToken: string }
  | { status: 'rejected'; error: GmailOAuthError }
  | { status: 'no-refresh-token' | 'scope-refused' | 'invalid-response' | 'unreachable' };

const tokenShape = (value: unknown, max: number): value is string => typeof value === 'string' && value.length > 0 && value.length <= max && /^[\x21-\x7e]+$/.test(value);

/** The authorization-code exchange. The access token is returned only so the caller can read the profile once; it is never stored. */
export async function exchangeGmailCode(input: {
  fetch: GmailFetch; endpoints: Pick<GmailEndpoints, 'tokenUrl'>; clientId: string; clientSecret: string; redirectUri: string; code: string; codeVerifier: string;
}): Promise<GmailCodeExchange> {
  const result = await postForm(input.fetch, input.endpoints.tokenUrl, new URLSearchParams({
    grant_type: 'authorization_code', code: input.code, redirect_uri: input.redirectUri, code_verifier: input.codeVerifier, client_id: input.clientId, client_secret: input.clientSecret,
  }));
  if (result === 'unreachable' || result.status >= 500 || result.status === 429) return { status: 'unreachable' };
  if (result.status !== 200) return { status: 'rejected', error: errorName(result.json) };
  const json = result.json;
  const tokenType = json?.['token_type'];
  if (json === undefined || (typeof tokenType === 'string' && tokenType.toLowerCase() !== 'bearer')) return { status: 'invalid-response' };
  const scope = json['scope'];
  if (typeof scope === 'string') {
    const granted = scope.split(/\s+/).filter((s) => s.length > 0);
    if (!granted.includes(GMAIL_READONLY_SCOPE) || granted.some((s) => s !== GMAIL_READONLY_SCOPE)) return { status: 'scope-refused' };
  }
  const refreshToken = json['refresh_token'];
  if (typeof refreshToken !== 'string' || refreshToken.length === 0) return { status: 'no-refresh-token' };
  if (!tokenShape(refreshToken, 2048)) return { status: 'invalid-response' };
  const accessToken = json['access_token'];
  if (!tokenShape(accessToken, 4096)) return { status: 'invalid-response' };
  return { status: 'ok', refreshToken, accessToken };
}

export type GmailTokenRefresh = DriveTokenRefresh;

export const refreshGmailAccessToken = (input: { fetch: GmailFetch; endpoints: Pick<GmailEndpoints, 'tokenUrl'>; clientId: string; clientSecret: string; refreshToken: string }): Promise<GmailTokenRefresh> =>
  refreshDriveAccessToken(input);

/** Best-effort revocation of a refresh token at Google (the remove path). Never throws; true when Google confirmed. */
export const revokeGmailToken = (input: { fetch: GmailFetch; endpoints: Pick<GmailEndpoints, 'revokeUrl'>; refreshToken: string }): Promise<boolean> => revokeDriveToken(input);
