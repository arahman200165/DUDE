import { Value } from 'typebox/value';
import { describe, expect, it } from 'vitest';
import { HUB_AUDIT_EVENTS } from './audit.js';
import { HUB_SAVESPHERE_PATH } from './savesphere-notes.schema.js';
import {
  GMAIL_CONNECTION_ERRORS, GMAIL_CONNECTION_STATES, GMAIL_CONNECTION_WARNINGS, GMAIL_READONLY_SCOPE, GmailConsentRequest, GmailConsentStatus, HUB_SAVESPHERE_GMAIL_CALLBACK_PATH,
  HUB_SAVESPHERE_GMAIL_CONSENT_PATH, HUB_SAVESPHERE_MAIL_CONNECTIONS_PATH, MailConnection, MailConnectionLabelRequest, MailConnectionsResponse, saveSphereGmailConsentStatusPath, saveSphereMailConnectionPath,
} from './savesphere-gmail.schema.js';

describe('SaveSphere Gmail connector contract (Milestone 907)', () => {
  const connection = {
    id: 'c1', provider: 'gmail', accountHint: 'o***@example.test', labelName: 'SaveSphere', labelResolved: true, enabled: true, state: 'ok', lastError: null, lastPolledAt: null, lastSucceededAt: null,
    nextPollAt: null, linkedAt: '2026-12-08T10:00:00.000Z', lastCounts: null, warnings: ['testing-status-expiry'],
  };

  it('has fixed paths under the SaveSphere prefix, the read-only scope, closed lists and its two audit events', () => {
    expect(HUB_SAVESPHERE_MAIL_CONNECTIONS_PATH).toBe(`${HUB_SAVESPHERE_PATH}/mail/connections`);
    expect(HUB_SAVESPHERE_GMAIL_CONSENT_PATH).toBe(`${HUB_SAVESPHERE_PATH}/mail/connections/google/consent`);
    expect(HUB_SAVESPHERE_GMAIL_CALLBACK_PATH).toBe(`${HUB_SAVESPHERE_PATH}/mail/google/callback`);
    expect(saveSphereMailConnectionPath('c1')).toBe(`${HUB_SAVESPHERE_MAIL_CONNECTIONS_PATH}/c1`);
    expect(saveSphereGmailConsentStatusPath('a'.repeat(32))).toBe(`${HUB_SAVESPHERE_GMAIL_CONSENT_PATH}/${'a'.repeat(32)}`);
    expect(GMAIL_READONLY_SCOPE).toBe('https://www.googleapis.com/auth/gmail.readonly');
    expect(GMAIL_CONNECTION_ERRORS).toContain('reauthorize-needed');
    expect([...GMAIL_CONNECTION_STATES]).toEqual(['never-polled', 'ok', 'partial', 'backoff', 'error']);
    expect([...GMAIL_CONNECTION_WARNINGS]).toEqual(['testing-status-expiry', 'unverified-app-screen', 'likely-testing-expiry']);
    expect(HUB_AUDIT_EVENTS).toContain('savesphere.mail-connection-changed');
    expect(HUB_AUDIT_EVENTS).toContain('savesphere.mail-connector-polled');
  });

  it('answers with closed words, counts and a masked hint only; an unknown state, error or field is refused', () => {
    expect(Value.Check(MailConnection, connection)).toBe(true);
    expect(Value.Check(MailConnectionsResponse, { connections: [connection], google: { client: 'ready', redirectUri: null }, defaultLabel: 'SaveSphere', pollIntervalMinutes: 5 })).toBe(true);
    for (const bad of [{ ...connection, state: 'weird' }, { ...connection, lastError: 'Google said no' }, { ...connection, warnings: ['free text'] }, { ...connection, address: 'o@example.test' }]) {
      expect(Value.Check(MailConnection, bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it('checks requests: a printable label without control characters or edge spaces, no extra field', () => {
    expect(Value.Check(GmailConsentRequest, {})).toBe(true);
    expect(Value.Check(MailConnectionLabelRequest, { labelName: 'Read later/2026' })).toBe(true);
    for (const bad of [{ labelName: '' }, { labelName: ' lead' }, { labelName: 'trail ' }, { labelName: 'a\nb' }, { labelName: 'x'.repeat(226) }, { labelName: 'ok', extra: 1 }]) {
      expect(Value.Check(MailConnectionLabelRequest, bad), JSON.stringify(bad)).toBe(false);
    }
    expect(Value.Check(GmailConsentStatus, { state: 'failed', reason: 'api-disabled', connectionId: null })).toBe(true);
    expect(Value.Check(GmailConsentStatus, { state: 'failed', reason: 'whatever Google said', connectionId: null })).toBe(false);
  });
});
