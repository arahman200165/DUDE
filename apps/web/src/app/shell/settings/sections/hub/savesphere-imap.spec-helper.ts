import { TestBed } from '@angular/core/testing';
import type { ImapConnectionsResponse, ImapCreateRequest } from '@dude-devtools/contracts/hub';
import { vi } from 'vitest';
import { HUB_ADMIN } from '../../../../core/hub/hub-admin.token';
import { imapConnection } from '../../../../core/savesphere/savesphere-mail-connections.spec-helper';
import { fakeHubAdmin } from '../../../hub/fake-hub-admin.spec-helper';

export { byId, allById, setInput } from './savesphere-mail-panels.spec-helper';

/** An app password as a mailbox provider issues it. The leak spec scans for this exact string. */
export const IMAP_PASSWORD = 'abcd efgh ijkl mnop TOP-SECRET';

export const imapList = (over: Partial<ImapConnectionsResponse> = {}): ImapConnectionsResponse => ({
  connections: [imapConnection()], defaultFolder: 'INBOX', pollIntervalMinutes: 5, maxConnections: 5, ...over,
});

/** A Hub admin whose IMAP methods are vi.fn with plausible defaults; `extra` overrides any of them. */
export function provideImapAdmin(extra: Record<string, unknown> = {}) {
  const admin = Object.assign(fakeHubAdmin(), {
    listImapConnections: vi.fn(async () => imapList()),
    createImapConnection: vi.fn(async (_body: ImapCreateRequest) => imapConnection({ id: 'im2' })),
    listImapFolders: vi.fn(async () => ({ folders: [{ path: 'INBOX', name: 'INBOX', specialUse: null }, { path: 'Receipts', name: 'Receipts', specialUse: null }, { path: 'Archive', name: 'Archive', specialUse: '\\Archive' }], truncated: false })),
    setImapFolder: vi.fn(async (_id: string, body: { folder: string }) => imapConnection({ folder: body.folder })),
    setImapEnabled: vi.fn(async (_id: string, enabled: boolean) => imapConnection({ enabled })),
    pollImapConnection: vi.fn(async () => ({ connection: imapConnection(), outcome: 'ok' as const, counts: { mode: 'incremental' as const, captured: 2, duplicates: 0, skipped: 0, failed: 0 } })),
    removeImapConnection: vi.fn(async () => ({ removed: true as const })),
    ...extra,
  });
  TestBed.configureTestingModule({ providers: [{ provide: HUB_ADMIN, useValue: admin }] });
  return admin;
}
