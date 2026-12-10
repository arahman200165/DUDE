import { TestBed } from '@angular/core/testing';
import type { GraphConnectionsResponse, MailConnectionsResponse } from '@dude-devtools/contracts/hub';
import { vi } from 'vitest';
import { HUB_ADMIN } from '../../../../core/hub/hub-admin.token';
import { gmailConnection, graphConnection } from '../../../../core/savesphere/savesphere-mail-connections.spec-helper';
import { fakeHubAdmin } from '../../../hub/fake-hub-admin.spec-helper';

export { byId, allById, setInput } from './savesphere-mail-panels.spec-helper';

export const REDIRECT = 'https://hub.example.test/api/v1/savesphere/mail/google/callback';
export const MS_REDIRECT = 'https://hub.example.test/api/v1/savesphere/mail/microsoft/callback';
export const CLIENT_ID = '11111111-2222-3333-4444-555555555555';
export const GOOGLE_URL = 'https://accounts.google.test/o/oauth2/v2/auth?state=abc';
export const MS_URL = 'https://login.microsoftonline.test/common/oauth2/v2.0/authorize?state=abc';

export const gmailList = (over: Partial<MailConnectionsResponse> = {}): MailConnectionsResponse => ({
  connections: [gmailConnection()], google: { client: 'ready', redirectUri: REDIRECT }, defaultLabel: 'SaveSphere', pollIntervalMinutes: 5, ...over,
});
export const graphList = (over: Partial<GraphConnectionsResponse> = {}): GraphConnectionsResponse => ({
  connections: [graphConnection()], redirectUri: MS_REDIRECT, defaultFolder: 'inbox', pollIntervalMinutes: 5, maxConnections: 5, ...over,
});

/** A Hub admin whose Gmail and Graph connection methods are vi.fn with plausible defaults; `extra` overrides any of them. */
export function provideConnectionsAdmin(extra: Record<string, unknown> = {}) {
  const admin = Object.assign(fakeHubAdmin(), {
    listMailConnections: vi.fn(async () => gmailList()),
    startGmailConsent: vi.fn(async () => ({ pendingId: 'a'.repeat(32), authorizationUrl: GOOGLE_URL, redirectUri: REDIRECT, expiresAt: '2099-01-01T00:00:00.000Z' })),
    gmailConsentStatus: vi.fn(async () => ({ state: 'waiting' as const, reason: null, connectionId: null })),
    setMailConnectionLabel: vi.fn(async () => gmailConnection({ labelName: 'Other' })),
    setMailConnectionEnabled: vi.fn(async (_id: string, enabled: boolean) => gmailConnection({ enabled })),
    pollMailConnection: vi.fn(async () => ({ connection: gmailConnection(), outcome: 'ok' as const, counts: { mode: 'incremental' as const, captured: 2, duplicates: 0, skipped: 0, failed: 0 } })),
    removeMailConnection: vi.fn(async () => ({ removed: true as const, revoked: true })),
    listGraphConnections: vi.fn(async () => graphList()),
    startGraphConsent: vi.fn(async () => ({ pendingId: 'b'.repeat(32), authorizationUrl: MS_URL, redirectUri: MS_REDIRECT, expiresAt: '2099-01-01T00:00:00.000Z' })),
    graphConsentStatus: vi.fn(async () => ({ state: 'waiting' as const, reason: null, connectionId: null })),
    listGraphFolders: vi.fn(async () => ({ folders: [{ id: 'inbox-id', name: 'Inbox', parentId: null, totalItems: 3 }, { id: 'rec-id', name: 'Receipts', parentId: null, totalItems: 1 }], truncated: false })),
    setGraphWatch: vi.fn(async () => graphConnection()),
    setGraphTeams: vi.fn(async () => graphConnection({ teams: true })),
    setGraphEnabled: vi.fn(async (_id: string, enabled: boolean) => graphConnection({ enabled })),
    pollGraphConnection: vi.fn(async () => ({ connection: graphConnection(), outcome: 'ok' as const, counts: { mode: 'incremental' as const, captured: 1, duplicates: 0, skipped: 0, failed: 0, teams: 0 } })),
    removeGraphConnection: vi.fn(async () => ({ removed: true as const })),
    ...extra,
  });
  TestBed.configureTestingModule({ providers: [{ provide: HUB_ADMIN, useValue: admin }] });
  return admin;
}
