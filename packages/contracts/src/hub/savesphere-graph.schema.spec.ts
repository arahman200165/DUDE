import { Value } from 'typebox/value';
import { describe, expect, it } from 'vitest';
import { HUB_AUDIT_EVENTS } from './audit.js';
import { HUB_SAVESPHERE_MAIL_CONNECTIONS_PATH } from './savesphere-gmail.schema.js';
import { HUB_SAVESPHERE_PATH, SAVESPHERE_ERROR_REASONS } from './savesphere-notes.schema.js';
import {
  GRAPH_BASE_SCOPES, GRAPH_CHAT_SCOPE, GRAPH_CONNECTIONS_MAX, GRAPH_CONNECTION_ERRORS, GRAPH_CONSUMER_TENANT_ID, GraphConnection, GraphConnectionsResponse, GraphConsentRequest, GraphConsentStatus,
  GraphEnabledRequest, GraphTeamsRequest, GraphWatchRequest, HUB_SAVESPHERE_GRAPH_CALLBACK_PATH, HUB_SAVESPHERE_GRAPH_CONNECTIONS_PATH, HUB_SAVESPHERE_GRAPH_CONSENT_PATH, saveSphereGraphConnectionPath,
  saveSphereGraphConsentStatusPath,
} from './savesphere-graph.schema.js';

describe('SaveSphere Microsoft Graph connector contract (Milestone 908)', () => {
  const connection = {
    id: 'c1', provider: 'microsoft', accountHint: 'o***@example.test', accountKind: 'work', tenantId: '11111111-2222-3333-4444-555555555555', authority: 'organizations', clientId: '22222222-3333-4444-5555-666666666666',
    folderId: 'inbox', folderName: 'Inbox', category: null, teams: false, teamsAvailable: true, teamsError: null, employerPolicyAcknowledged: true, enabled: true, state: 'ok', lastError: null, lastPolledAt: null,
    lastSucceededAt: null, nextPollAt: null, linkedAt: '2026-12-08T10:00:00.000Z', lastCounts: null,
  };

  it('has fixed paths under the mail connections prefix, read-only scopes, Chat.Read apart, the consumer tenant, closed lists and the limit', () => {
    expect(HUB_SAVESPHERE_GRAPH_CONNECTIONS_PATH).toBe(`${HUB_SAVESPHERE_MAIL_CONNECTIONS_PATH}/microsoft`);
    expect(HUB_SAVESPHERE_GRAPH_CONSENT_PATH).toBe(`${HUB_SAVESPHERE_PATH}/mail/connections/microsoft/consent`);
    expect(HUB_SAVESPHERE_GRAPH_CALLBACK_PATH).toBe(`${HUB_SAVESPHERE_PATH}/mail/microsoft/callback`);
    expect(saveSphereGraphConnectionPath('c1')).toBe(`${HUB_SAVESPHERE_GRAPH_CONNECTIONS_PATH}/c1`);
    expect(saveSphereGraphConsentStatusPath('a'.repeat(32))).toBe(`${HUB_SAVESPHERE_GRAPH_CONSENT_PATH}/${'a'.repeat(32)}`);
    expect([...GRAPH_BASE_SCOPES]).toEqual(['openid', 'offline_access', 'User.Read', 'Notes.Read', 'Mail.Read']);
    expect(GRAPH_BASE_SCOPES).not.toContain(GRAPH_CHAT_SCOPE);
    expect(GRAPH_CONSUMER_TENANT_ID).toBe('9188040d-6c67-4c5b-b112-36a304b66dad');
    expect(GRAPH_CONNECTIONS_MAX).toBe(5);
    for (const code of ['admin-consent-required', 'reauthorize-needed', 'folder-not-found', 'category-not-found', 'rate-limited', 'unavailable', 'secret-unreadable', 'internal']) expect(GRAPH_CONNECTION_ERRORS).toContain(code);
    for (const reason of ['employer-policy-unacknowledged', 'teams-not-supported', 'teams-consent-needed']) expect(SAVESPHERE_ERROR_REASONS).toContain(reason);
    expect(HUB_AUDIT_EVENTS).toContain('savesphere.mail-connection-changed');
  });

  it('answers with closed words, counts and a masked hint only; an unknown state, error, kind or field is refused', () => {
    expect(Value.Check(GraphConnection, connection)).toBe(true);
    expect(Value.Check(GraphConnectionsResponse, { connections: [connection], redirectUri: null, defaultFolder: 'inbox', pollIntervalMinutes: 5, maxConnections: 5 })).toBe(true);
    for (const bad of [{ ...connection, state: 'weird' }, { ...connection, lastError: 'Microsoft said no' }, { ...connection, accountKind: 'guest' }, { ...connection, teamsError: 'free text' }, { ...connection, address: 'o@example.test' }]) {
      expect(Value.Check(GraphConnection, bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it('checks requests: a GUID client id, a closed authority, a folder or category with no control characters, no extra field', () => {
    const ok = { clientId: '22222222-3333-4444-5555-666666666666', authority: 'consumers' };
    expect(Value.Check(GraphConsentRequest, ok)).toBe(true);
    expect(Value.Check(GraphConsentRequest, { ...ok, authority: 'organizations', acknowledgedEmployerPolicy: true, folderId: 'AAMk-1=', category: 'Read later', includeExisting: false, teams: true })).toBe(true);
    for (const bad of [{ ...ok, clientId: 'not a guid' }, { ...ok, authority: 'tenant-id' }, { ...ok, folderId: 'bad id' }, { ...ok, category: ' edge' }, { ...ok, category: 'a\nb' }, { ...ok, extra: 1 }, { authority: 'consumers' }]) {
      expect(Value.Check(GraphConsentRequest, bad), JSON.stringify(bad)).toBe(false);
    }
    expect(Value.Check(GraphWatchRequest, { folderId: null, category: 'Keep' })).toBe(true);
    expect(Value.Check(GraphWatchRequest, { folderId: 'inbox', category: null, includeExisting: true })).toBe(true);
    expect(Value.Check(GraphWatchRequest, { folderId: 'inbox', other: 1 })).toBe(false);
    expect(Value.Check(GraphTeamsRequest, { enabled: true })).toBe(true);
    expect(Value.Check(GraphTeamsRequest, { enabled: 'yes' })).toBe(false);
    expect(Value.Check(GraphEnabledRequest, { enabled: false })).toBe(true);
    expect(Value.Check(GraphConsentStatus, { state: 'failed', reason: 'admin-consent-required', connectionId: null })).toBe(true);
    expect(Value.Check(GraphConsentStatus, { state: 'failed', reason: 'because', connectionId: null })).toBe(false);
  });
});
