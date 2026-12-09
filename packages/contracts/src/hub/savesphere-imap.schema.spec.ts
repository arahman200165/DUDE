import { Value } from 'typebox/value';
import { describe, expect, it } from 'vitest';
import { HUB_AUDIT_EVENTS } from './audit.js';
import { HUB_SAVESPHERE_MAIL_CONNECTIONS_PATH } from './savesphere-gmail.schema.js';
import { SAVESPHERE_ERROR_REASONS } from './savesphere-notes.schema.js';
import {
  HUB_SAVESPHERE_IMAP_CONNECTIONS_PATH, IMAP_CONNECTIONS_MAX, IMAP_CONNECTION_ERRORS, IMAP_DEFAULT_FOLDER, IMAP_POLL_INTERVAL_MINUTES, IMAP_SECURITIES, ImapConnection, ImapConnectionsResponse,
  ImapCreateRequest, ImapEnabledRequest, ImapSetFolderRequest, saveSphereImapConnectionPath,
} from './savesphere-imap.schema.js';

describe('SaveSphere IMAP connector contract (Milestone 909)', () => {
  const connection = {
    id: 'c1', provider: 'imap', host: 'imap.example.test', port: 993, security: 'tls', usernameHint: 'o***@example.test', folder: 'INBOX', allowSelfSigned: false, enabled: true, state: 'ok',
    lastError: null, lastPolledAt: null, lastSucceededAt: null, nextPollAt: null, linkedAt: '2026-12-09T10:00:00.000Z', lastCounts: null,
  };
  const create = { host: 'imap.example.test', port: 993, security: 'tls', username: 'owner@example.test', password: 'app password' };

  it('has a fixed path under the mail connections prefix, TLS or STARTTLS only (no plaintext), closed lists and the limits', () => {
    expect(HUB_SAVESPHERE_IMAP_CONNECTIONS_PATH).toBe(`${HUB_SAVESPHERE_MAIL_CONNECTIONS_PATH}/imap`);
    expect(saveSphereImapConnectionPath('c1')).toBe(`${HUB_SAVESPHERE_IMAP_CONNECTIONS_PATH}/c1`);
    expect([...IMAP_SECURITIES]).toEqual(['tls', 'starttls']);
    expect([IMAP_CONNECTIONS_MAX, IMAP_POLL_INTERVAL_MINUTES, IMAP_DEFAULT_FOLDER]).toEqual([5, 5, 'INBOX']);
    for (const code of ['auth-failed', 'tls-failed', 'host-unreachable', 'folder-not-found', 'rate-limited', 'unavailable', 'secret-unreadable', 'internal']) expect(IMAP_CONNECTION_ERRORS).toContain(code);
    for (const reason of ['imap-auth-failed', 'imap-tls-failed', 'imap-host-unreachable', 'imap-folder-not-found', 'imap-rate-limited']) expect(SAVESPHERE_ERROR_REASONS).toContain(reason);
    expect(HUB_AUDIT_EVENTS).toContain('savesphere.mail-connection-changed');
  });

  it('answers with closed words, counts and a masked hint only; an unknown state, error, security or field (a password, a user name) is refused', () => {
    expect(Value.Check(ImapConnection, connection)).toBe(true);
    expect(Value.Check(ImapConnectionsResponse, { connections: [connection], defaultFolder: 'INBOX', pollIntervalMinutes: 5, maxConnections: 5 })).toBe(true);
    for (const bad of [{ ...connection, state: 'weird' }, { ...connection, lastError: 'server said no' }, { ...connection, security: 'none' }, { ...connection, password: 'x' }, { ...connection, username: 'owner@example.test' }]) {
      expect(Value.Check(ImapConnection, bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it('checks requests: a host name or address, a port, TLS or STARTTLS, text with no control characters, no extra field', () => {
    expect(Value.Check(ImapCreateRequest, create)).toBe(true);
    expect(Value.Check(ImapCreateRequest, { ...create, folder: 'Archive/2026 é', includeExisting: false, allowSelfSigned: true, security: 'starttls' })).toBe(true);
    expect(Value.Check(ImapCreateRequest, { ...create, host: '[::1]'.slice(1, -1) })).toBe(true);
    for (const bad of [{ ...create, host: 'imap.example.test/x' }, { ...create, host: 'a b' }, { ...create, host: 'user@host' }, { ...create, port: 0 }, { ...create, port: 70000 }, { ...create, security: 'plain' }, { ...create, password: '' }, { ...create, password: 'a\nb' }, { ...create, username: 'a\u0000b' }, { ...create, folder: 'a\tb' }, { ...create, extra: 1 }, { host: create.host }]) {
      expect(Value.Check(ImapCreateRequest, bad), JSON.stringify(bad)).toBe(false);
    }
    expect(Value.Check(ImapSetFolderRequest, { folder: 'Receipts', includeExisting: true })).toBe(true);
    expect(Value.Check(ImapSetFolderRequest, { folder: '' })).toBe(false);
    expect(Value.Check(ImapSetFolderRequest, { folder: 'x', other: 1 })).toBe(false);
    expect(Value.Check(ImapEnabledRequest, { enabled: false })).toBe(true);
    expect(Value.Check(ImapEnabledRequest, { enabled: 'no' })).toBe(false);
  });
});
