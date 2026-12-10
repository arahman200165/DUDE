import { describe, expect, it } from 'vitest';
import {
  GMAIL_CONSENT_FAILURE_WORDS, GRAPH_CONSENT_FAILURE_WORDS, GRAPH_ERROR_WORDS, MAIL_CONNECTION_REMOVE_ACTION, MAIL_CONNECTION_REMOVE_CONSEQUENCE_CLASS, connectionErrorWords, connectionState,
  describeGraphWatch, gmailConsentFailureWords, graphConsentFailureWords, isSafeConsentUrl, toConsentOutcome, toGmailConnectionView, toGmailLinkView, toGraphConnectionView, toGraphConsentRequest,
  toTeamsView, validateCategory, validateClientId, validateGmailLabel, EMPTY_GRAPH_LINK_FORM,
} from './savesphere-mail-connections';
import { gmailConnection, graphConnection, imapConnection } from './savesphere-mail-connections.spec-helper';
import {
  EMPTY_IMAP_LINK_FORM, IMAP_ERROR_WORDS, IMAP_REFUSAL_WORDS, IMAP_REMOVE_CONSEQUENCE_CLASS, defaultImapPort, imapErrorWords, imapPasswordShape, toImapConnectionView, toImapDetails, validateImapFolder,
  validateImapHost, validateImapPort, validateImapUsername,
} from './savesphere-mail-connections';
import { IMAP_CONNECTION_ERRORS } from '@dude-devtools/contracts/hub';

describe('connection state words', () => {
  it('words every state and says Paused for a paused connection whatever its last state was', () => {
    expect(connectionState('ok', true)).toEqual({ label: 'Working', tone: 'ok' });
    expect(connectionState('error', true).tone).toBe('bad');
    expect(connectionState('backoff', true).tone).toBe('wait');
    expect(connectionState('error', false)).toEqual({ label: 'Paused', tone: 'off' });
    expect(connectionState('from-a-newer-hub', true).label).toBe('Unknown');
  });
});

describe('Gmail views', () => {
  it('builds a connection view with the label, counts and fixed error and warning sentences', () => {
    const v = toGmailConnectionView(gmailConnection({ state: 'error', lastError: 'reauthorize-needed', warnings: ['testing-status-expiry'], labelResolved: false }));
    expect(v).toMatchObject({ account: 'o***@example.test', label: 'SaveSphere', labelFound: 'not checked yet', toggleLabel: 'Pause' });
    expect(v.error).toContain('Link the account again');
    expect(v.warnings[0]).toContain('7 days');
    expect(v.counts).toContain('2 saved');
    expect(toGmailConnectionView(gmailConnection({ enabled: false })).toggleLabel).toBe('Resume');
  });

  it('describes the Google client, the exact redirect address and whether the Hub is full', () => {
    const view = toGmailLinkView({ connections: [gmailConnection()], google: { client: 'ready', redirectUri: 'https://hub.example/api/v1/savesphere/mail/google/callback' }, defaultLabel: 'SaveSphere', pollIntervalMinutes: 5 }, 1);
    expect(view).toMatchObject({ ready: true, redirectUri: 'https://hub.example/api/v1/savesphere/mail/google/callback', full: true, defaultLabel: 'SaveSphere' });
    const blocked = toGmailLinkView({ connections: [], google: { client: 'not-google', redirectUri: null }, defaultLabel: 'SaveSphere', pollIntervalMinutes: 5 }, 5);
    expect(blocked.ready).toBe(false);
    expect(blocked.clientWords).toContain('another provider');
  });

  it('validates the label name', () => {
    expect(validateGmailLabel('')).not.toBeNull();
    expect(validateGmailLabel('  ')).not.toBeNull();
    expect(validateGmailLabel('Save Sphere')).toBeNull();
    expect(validateGmailLabel('a\u0007b')).not.toBeNull();
    expect(validateGmailLabel('x'.repeat(226))).not.toBeNull();
  });

  it('words consent failures with fixed sentences and a safe fallback', () => {
    expect(gmailConsentFailureWords('declined')).toBe(GMAIL_CONSENT_FAILURE_WORDS.declined);
    expect(gmailConsentFailureWords('invalid_scope')).toContain('redirect address');
    expect(gmailConsentFailureWords(null)).toContain('nothing was linked');
  });
});

describe('Microsoft views', () => {
  it('says plainly that an organisation blocked the app and what to do instead', () => {
    const v = toGraphConnectionView(graphConnection({ state: 'error', lastError: 'admin-consent-required' }));
    expect(v.adminBlocked).toBe(true);
    expect(v.error).toContain('Your organisation blocked this app');
    expect(v.error).toContain('Forward or copy');
    expect(Object.keys(GRAPH_ERROR_WORDS)).toHaveLength(9);
  });

  it('describes the watch as folder, category, or both', () => {
    expect(describeGraphWatch({ folderId: 'inbox', folderName: null, category: null })).toBe('Folder: Inbox');
    expect(describeGraphWatch({ folderId: 'x', folderName: 'Receipts', category: null })).toBe('Folder: Receipts');
    expect(describeGraphWatch({ folderId: null, folderName: null, category: 'Save' })).toContain('category "Save"');
    expect(describeGraphWatch({ folderId: 'x', folderName: 'Receipts', category: 'Save' })).toBe('Messages in Receipts carrying the category "Save"');
  });

  it('offers Teams only for a work account linked with the permission, and explains every other case in words', () => {
    expect(toTeamsView(graphConnection({ teams: true }))).toMatchObject({ canToggle: true, on: true, note: null });
    const personal = toTeamsView(graphConnection({ accountKind: 'personal', teamsAvailable: false }));
    expect(personal.canToggle).toBe(false);
    expect(personal.note).toContain('work or school account');
    const relink = toTeamsView(graphConnection({ teamsAvailable: false }));
    expect(relink).toMatchObject({ canToggle: false });
    expect(relink.note).toContain('link again');
    expect(toTeamsView(graphConnection({ teams: true, teamsError: 'teams-forbidden' })).note).toContain('does not allow');
  });

  it('validates the client ID and the category', () => {
    expect(validateClientId('')).not.toBeNull();
    expect(validateClientId('short')).not.toBeNull();
    expect(validateClientId('11111111-2222-3333-4444-555555555555')).toBeNull();
    expect(validateClientId('has space in it 1234')).not.toBeNull();
    expect(validateCategory('')).toBeNull();
    expect(validateCategory('Save to SaveSphere')).toBeNull();
    expect(validateCategory('bad\u0001')).not.toBeNull();
  });

  const form = { ...EMPTY_GRAPH_LINK_FORM, clientId: '11111111-2222-3333-4444-555555555555' };

  it('needs the employer acknowledgement for every authority but personal, and sends it as true', () => {
    expect(toGraphConsentRequest({ ...form, authority: 'organizations' }, false, false)).toMatchObject({ ok: false });
    expect(toGraphConsentRequest({ ...form, authority: 'common' }, false, false)).toMatchObject({ ok: false });
    expect(toGraphConsentRequest({ ...form, authority: 'consumers' }, false, false)).toMatchObject({ ok: true, request: { authority: 'consumers' } });
    expect(toGraphConsentRequest({ ...form, authority: 'consumers' }, false, true)).toMatchObject({ ok: false });
    const ok = toGraphConsentRequest({ ...form, authority: 'organizations', category: ' Save ', teams: true }, true, false);
    expect(ok).toEqual({ ok: true, request: { clientId: form.clientId, authority: 'organizations', acknowledgedEmployerPolicy: true, category: 'Save', teams: true } });
  });

  it('sends Teams only with the organisations authority and no acknowledgement when none was given', () => {
    const personal = toGraphConsentRequest({ ...form, authority: 'consumers', teams: true }, false, false);
    expect(personal).toMatchObject({ ok: true });
    expect((personal as { request: object }).request).toEqual({ clientId: form.clientId, authority: 'consumers' });
    const common = toGraphConsentRequest({ ...form, authority: 'common', teams: true }, true, false) as { request: { teams?: boolean } };
    expect(common.request.teams).toBeUndefined();
  });

  it('words consent failures, including an administrator refusal', () => {
    expect(graphConsentFailureWords('admin-consent-required')).toContain('Your organisation blocked this app');
    expect(graphConsentFailureWords('client-not-public')).toContain('app registration');
    expect(graphConsentFailureWords('declined')).toBe(GRAPH_CONSENT_FAILURE_WORDS.declined);
    expect(graphConsentFailureWords('interaction_required')).toContain('nothing was linked');
  });
});

describe('consent polling and errors', () => {
  it('turns a consent status into waiting, done or a fixed failure', () => {
    expect(toConsentOutcome('gmail', { state: 'waiting', reason: null, connectionId: null })).toEqual({ kind: 'waiting' });
    expect(toConsentOutcome('microsoft', { state: 'authorized', reason: null, connectionId: 'x' })).toEqual({ kind: 'done' });
    expect(toConsentOutcome('gmail', { state: 'failed', reason: 'declined', connectionId: null })).toMatchObject({ kind: 'failed', message: expect.stringContaining('declined') });
    expect(toConsentOutcome('microsoft', { state: 'expired', reason: null, connectionId: null })).toMatchObject({ kind: 'failed' });
    expect(toConsentOutcome('microsoft', { state: 'unknown', reason: null, connectionId: null })).toMatchObject({ kind: 'failed' });
  });

  it('only offers an https address as a sign-in link', () => {
    expect(isSafeConsentUrl('https://accounts.google.com/o/oauth2/v2/auth?x=1')).toBe(true);
    expect(isSafeConsentUrl('http://accounts.google.com/')).toBe(false);
    expect(isSafeConsentUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeConsentUrl('')).toBe(false);
  });

  it('words failed calls by closed code and never repeats the Hub text', () => {
    for (const code of ['step-up-required', 'forbidden', 'network', 'unauthorized', 'rate-limited', 'conflict', 'bad-request', 'not-found', 'weird']) expect(connectionErrorWords(code, 'Try again.').length).toBeGreaterThan(10);
  });

  it('tags removal with its consequence classes', () => {
    expect(MAIL_CONNECTION_REMOVE_ACTION).toBe('savesphere.mail-connection-remove');
    expect([...MAIL_CONNECTION_REMOVE_CONSEQUENCE_CLASS]).toEqual(['remote-write', 'secret-management']);
  });
});

describe('IMAP rules', () => {
  const ok = { ...EMPTY_IMAP_LINK_FORM, host: ' imap.example.test ', username: ' owner@example.test ' };

  it('views a connection: masked account, server with its security word, Inbox wording, state, counts and a fixed error sentence', () => {
    const v = toImapConnectionView(imapConnection({ state: 'error', lastError: 'auth-failed', allowSelfSigned: true }));
    expect(v).toMatchObject({ account: 'o***@example.test', server: 'imap.example.test:993, TLS', folder: 'Inbox', selfSigned: true, toggleLabel: 'Pause' });
    expect(v.error).toContain('refused the user name or password');
    expect(v.counts).toContain('4 saved');
    expect(toImapConnectionView(imapConnection({ security: 'starttls', port: 143, folder: 'Receipts', enabled: false }))).toMatchObject({ server: 'imap.example.test:143, STARTTLS', folder: 'Receipts', toggleLabel: 'Resume', state: { label: 'Paused' } });
  });

  it('words every closed error code and every closed refusal reason, never the Hub text', () => {
    for (const code of IMAP_CONNECTION_ERRORS) expect(IMAP_ERROR_WORDS[code], code).toMatch(/\w/);
    for (const reason of ['imap-auth-failed', 'imap-tls-failed', 'imap-host-unreachable', 'imap-folder-not-found', 'imap-rate-limited']) expect(IMAP_REFUSAL_WORDS[reason]).toContain('Nothing');
    expect(imapErrorWords('imap-auth-failed', 'x')).toBe(IMAP_REFUSAL_WORDS['imap-auth-failed']);
    expect(imapErrorWords('step-up-required', 'Retry.')).toBe(connectionErrorWords('step-up-required', 'Retry.'));
    expect(toImapConnectionView(imapConnection({ lastError: 'made-up' as never })).error).toContain('could not name');
  });

  it('validates the host, port, user name and folder, and builds the request without a password, trimmed, with the Inbox as an absent folder', () => {
    expect(validateImapHost('')).not.toBeNull();
    for (const bad of ['imap.example.com/x', 'a b', 'user@host', 'http://x']) expect(validateImapHost(bad), bad).not.toBeNull();
    expect(validateImapHost('imap.example.com')).toBeNull();
    expect(validateImapHost('192.168.1.5')).toBeNull();
    for (const bad of ['', '0', '65536', 'abc', '99999999', '-1']) expect(validateImapPort(bad), bad).not.toBeNull();
    expect(validateImapPort('993')).toBeNull();
    expect(validateImapUsername('')).not.toBeNull();
    expect(validateImapUsername('a\nb')).not.toBeNull();
    expect(validateImapFolder('')).toBeNull();
    expect(validateImapFolder('a\tb')).not.toBeNull();
    expect(toImapDetails(ok)).toEqual({ ok: true, details: { host: 'imap.example.test', port: 993, security: 'tls', username: 'owner@example.test', includeExisting: false } });
    expect(toImapDetails({ ...ok, folder: ' Receipts ', allowSelfSigned: true, includeExisting: true, security: 'starttls', port: '143' })).toEqual({
      ok: true, details: { host: 'imap.example.test', port: 143, security: 'starttls', username: 'owner@example.test', folder: 'Receipts', includeExisting: true, allowSelfSigned: true },
    });
    expect(toImapDetails({ ...ok, host: '' })).toMatchObject({ ok: false });
    expect(JSON.stringify(toImapDetails(ok))).not.toContain('password');
    expect([defaultImapPort('tls'), defaultImapPort('starttls')]).toEqual([993, 143]);
  });

  it('knows a password only by its shape', () => {
    expect([imapPasswordShape(''), imapPasswordShape('app password'), imapPasswordShape('a\nb'), imapPasswordShape('x'.repeat(513))]).toEqual(['empty', 'ok', 'invalid', 'invalid']);
  });

  it('tags removal as secret-management only: nothing remote is written', () => {
    expect([...IMAP_REMOVE_CONSEQUENCE_CLASS]).toEqual(['secret-management']);
  });
});
