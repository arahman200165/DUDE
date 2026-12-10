import type { GraphConnection, ImapConnection, MailConnection } from '@dude-devtools/contracts/hub';

export const gmailConnection = (over: Partial<MailConnection> = {}): MailConnection => ({
  id: 'gm1', provider: 'gmail', accountHint: 'o***@example.test', labelName: 'SaveSphere', labelResolved: true, enabled: true, state: 'ok', lastError: null, lastPolledAt: '2026-12-01T10:00:00.000Z',
  lastSucceededAt: '2026-12-01T10:00:00.000Z', nextPollAt: null, linkedAt: '2026-11-01T10:00:00.000Z', lastCounts: { mode: 'incremental', captured: 2, duplicates: 1, skipped: 0, failed: 0 }, warnings: [], ...over,
});

export const graphConnection = (over: Partial<GraphConnection> = {}): GraphConnection => ({
  id: 'ms1', provider: 'microsoft', accountHint: 'a***@contoso.test', accountKind: 'work', tenantId: 'tenant-1', authority: 'organizations', clientId: '11111111-2222-3333-4444-555555555555', folderId: 'inbox',
  folderName: 'Inbox', category: null, teams: false, teamsAvailable: true, teamsError: null, employerPolicyAcknowledged: true, enabled: true, state: 'ok', lastError: null, lastPolledAt: '2026-12-01T10:00:00.000Z',
  lastSucceededAt: null, nextPollAt: null, linkedAt: '2026-11-01T10:00:00.000Z', lastCounts: { mode: 'incremental', captured: 1, duplicates: 0, skipped: 0, failed: 0, teams: 3 }, ...over,
});

export const imapConnection = (over: Partial<ImapConnection> = {}): ImapConnection => ({
  id: 'im1', provider: 'imap', host: 'imap.example.test', port: 993, security: 'tls', usernameHint: 'o***@example.test', folder: 'INBOX', allowSelfSigned: false, enabled: true, state: 'ok', lastError: null,
  lastPolledAt: '2026-12-01T10:00:00.000Z', lastSucceededAt: '2026-12-01T10:00:00.000Z', nextPollAt: null, linkedAt: '2026-11-01T10:00:00.000Z',
  lastCounts: { mode: 'incremental', captured: 4, duplicates: 1, skipped: 0, failed: 0 }, ...over,
});
