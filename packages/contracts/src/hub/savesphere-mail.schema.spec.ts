import { Value } from 'typebox/value';
import { describe, expect, it } from 'vitest';
import { HUB_AUDIT_EVENTS } from './audit.js';
import { HUB_INGEST_PATHS, INGEST_PATH_PREFIX, INGEST_SCOPES } from './ingest.schema.js';
import {
  HUB_INGEST_MAIL_PATH, HUB_SAVESPHERE_MAIL_ALLOWLIST_PATH, HUB_SAVESPHERE_MAIL_SETTINGS_PATH, MAIL_ALLOWLIST_MAX, MAIL_CF_AUTH_VERDICTS, MAIL_DROP_REASONS, MAIL_INGEST_MAX_BYTES,
  MailAllowlistUpdateRequest, MailIngestHeaders, MailIngestResponse, MailSettingsResponse, isMailCfAuthVerdict, normalizeMailAddress, normalizeMailAllowlistEntry,
} from './savesphere-mail.schema.js';

describe('SaveSphere mail contract (Milestone 905)', () => {
  it('puts the mail route in the token-only namespace with the ingest:mail scope, and the settings beside the other capture settings', () => {
    expect(HUB_INGEST_MAIL_PATH).toBe('/api/v1/ingest/mail');
    expect(HUB_INGEST_PATHS.mail.startsWith(INGEST_PATH_PREFIX)).toBe(true);
    expect(INGEST_SCOPES).toContain('ingest:mail');
    expect(HUB_SAVESPHERE_MAIL_ALLOWLIST_PATH).toBe('/api/v1/savesphere/settings/mail-allowlist');
    expect(HUB_SAVESPHERE_MAIL_SETTINGS_PATH).toBe('/api/v1/savesphere/settings/mail');
    expect(MAIL_INGEST_MAX_BYTES).toBe(25 * 1024 * 1024);
    for (const event of ['savesphere.mail-received', 'savesphere.mail-dropped', 'savesphere.mail-settings-updated']) expect(HUB_AUDIT_EVENTS).toContain(event);
  });

  it('has closed verdict and drop-reason sets', () => {
    expect([...MAIL_CF_AUTH_VERDICTS]).toEqual(['dmarc=pass', 'dmarc=fail', 'dmarc=none', 'unavailable']);
    expect(isMailCfAuthVerdict('dmarc=pass')).toBe(true);
    expect(isMailCfAuthVerdict('spf=pass')).toBe(false);
    expect([...MAIL_DROP_REASONS]).toEqual(['unauthenticated', 'sender-not-allowed', 'unparseable', 'too-large', 'no-sender']);
  });

  it('checks the Worker headers', () => {
    const ok = { 'x-dude-raw-size': '1234', 'x-dude-cf-auth': 'dmarc=pass', 'x-dude-envelope-from': 'a@example.com' };
    expect(Value.Check(MailIngestHeaders, ok)).toBe(true);
    expect(Value.Check(MailIngestHeaders, { ...ok, 'x-dude-raw-size': '12x' })).toBe(false);
    expect(Value.Check(MailIngestHeaders, { ...ok, 'x-dude-raw-size': '1234567890' })).toBe(false);
    expect(Value.Check(MailIngestHeaders, { ...ok, 'x-dude-cf-auth': 'dmarc=maybe' })).toBe(false);
    expect(Value.Check(MailIngestHeaders, { 'x-dude-cf-auth': 'unavailable' })).toBe(false);
  });

  it('validates the answers and refuses extra fields', () => {
    expect(Value.Check(MailIngestResponse, { result: 'dropped', reason: 'unauthenticated', duplicate: false, itemId: null })).toBe(true);
    expect(Value.Check(MailIngestResponse, { result: 'accepted', reason: null, duplicate: true, itemId: 'abc' })).toBe(true);
    expect(Value.Check(MailIngestResponse, { result: 'dropped', reason: 'spam', duplicate: false, itemId: null })).toBe(false);
    expect(Value.Check(MailIngestResponse, { result: 'dropped', reason: null, duplicate: false, itemId: null, from: 'a@b.c' })).toBe(false);
    const dropped = Object.fromEntries(MAIL_DROP_REASONS.map((r) => [r, 0]));
    expect(Value.Check(MailSettingsResponse, { allowlistSize: 0, accepted: 0, duplicates: 0, dropped, unparseable: 0, lastReceivedAt: null, lastAcceptedAt: null })).toBe(true);
    expect(Value.Check(MailSettingsResponse, { allowlistSize: 0, accepted: -1, duplicates: 0, dropped, unparseable: 0, lastReceivedAt: null, lastAcceptedAt: null })).toBe(false);
  });

  it('normalises allowlist entries: exact addresses and @domain only, lower case', () => {
    expect(normalizeMailAllowlistEntry('  Alice@Example.COM ')).toBe('alice@example.com');
    expect(normalizeMailAllowlistEntry('@Example.com')).toBe('@example.com');
    expect(normalizeMailAllowlistEntry("o'brien+tag@mail.example.co.uk")).toBe("o'brien+tag@mail.example.co.uk");
    for (const bad of ['', 'example.com', '@', '@com', '*@example.com', '@*.example.com', 'Alice <a@example.com>', 'a@b@example.com', 'a b@example.com', 'a@exa mple.com', 'a@-example.com', 'münchen@example.com', 'a@münchen.de', `${'a'.repeat(65)}@example.com`]) {
      expect(normalizeMailAllowlistEntry(bad), bad).toBeNull();
    }
    expect(normalizeMailAddress('Bob@Example.com')).toBe('bob@example.com');
    expect(normalizeMailAddress('@example.com')).toBeNull();
  });

  it('caps the replacement list at 200 entries', () => {
    expect(Value.Check(MailAllowlistUpdateRequest, { entries: Array.from({ length: MAIL_ALLOWLIST_MAX }, (_, i) => `a${i}@example.com`) })).toBe(true);
    expect(Value.Check(MailAllowlistUpdateRequest, { entries: Array.from({ length: MAIL_ALLOWLIST_MAX + 1 }, (_, i) => `a${i}@example.com`) })).toBe(false);
    expect(Value.Check(MailAllowlistUpdateRequest, { entries: [], extra: 1 })).toBe(false);
  });
});
