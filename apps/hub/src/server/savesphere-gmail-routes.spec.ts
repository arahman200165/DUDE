import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Value } from 'typebox/value';
import {
  GmailConsentStart, GmailConsentStatus, HUB_AUDIT_EVENTS, HUB_SAVESPHERE_GMAIL_CALLBACK_PATH, MailConnection, MailConnectionPollResponse, MailConnectionRemoveResponse, MailConnectionsResponse,
} from '@dude-devtools/contracts/hub';
import { FAKE_ACCESS_TOKEN, FAKE_CLIENT_SECRET, FAKE_REFRESH_TOKEN, FakeGoogle } from '../savesphere/mail/gmail/fake-google.js';
import type { GoogleClientConfig } from '../savesphere/mail/gmail/gmail-connector.js';
import { parsedMail } from '../savesphere/mail/mail-fixtures.js';
import type { MailParser } from '../savesphere/mail/mail-parser.js';
import { STEP_UP_WINDOW_MS } from '../auth/sessions.js';
import { PASSWORD, cookieValueOf, startAuthHub } from './auth-test-helpers.js';
import type { ApiResult } from './auth-test-helpers.js';
import { hubLoggerOptions } from './logger.js';
import { request } from './test-helpers.js';
import { deviceBearerFor, startUploadHub } from './uploads-test-helpers.js';
import type { UploadHub } from './uploads-test-helpers.js';

/**
 * The Gmail connector routes (32-SS3, Milestone 907, PD-192) against the real Hub with a FAKE Google and Gmail (no network): who may call each route, step-up, the consent and its session-less
 * callback (the cross-site exemption only while a consent waits), a poll that captures, and that no token, secret, address or subject reaches a log line, an audit row or a response.
 */
const BASE = '/savesphere/mail/connections';
const CROSS_NAV = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
const READY: GoogleClientConfig = { state: 'ready', clientId: 'client-id.apps.example', clientSecret: FAKE_CLIENT_SECRET, redirectOrigin: 'https://hub.example.test' };
const ADDRESS = 'owner@example.test';

const parse: MailParser = async (raw) => {
  const text = new TextDecoder().decode(raw);
  const id = /^Message-ID: <([^>]*)>/m.exec(text)?.[1] ?? null;
  const body = text.split('\r\n\r\n')[1]?.trim() ?? '';
  return { ok: true, mail: parsedMail({ messageId: id, subject: 'Subject-MARKER', text: body, body: { kind: 'plain', value: body } }) };
};

const logLines: string[] = [];
const google = new FakeGoogle();
google.email = ADDRESS;
const tokens = new Map<string, string>();
let hub: UploadHub;
let session: { cookie: string; csrf: string };

beforeAll(async () => {
  hub = await startUploadHub({
    saveSphere: true,
    mail: { parse },
    gmail: {
      google: () => READY, fetch: google.fetch,
      secrets: { getToken: (id) => tokens.get(id) ?? null, putToken: (id, t) => { tokens.set(id, t); }, deleteToken: (id) => tokens.delete(id) },
    },
    rateLimit: { flood: { perMinute: 6_000_000, burst: 1_000_000 } },
    logger: hubLoggerOptions({ write: (chunk: string) => { logLines.push(chunk); } }, { DUDE_HUB_LOG_LEVEL: 'trace' }),
  });
  session = hub.owner;
});
afterAll(async () => { await hub.close(); });

const call = (method: string, path: string, body?: unknown, who: { cookie: string; csrf: string } = session): Promise<ApiResult> =>
  hub.call(method, path, { cookie: who.cookie, csrf: who.csrf, ...(body === undefined ? {} : { body }) });
const hubAudit = (event: string): Array<{ outcome: string; actor_kind: string; detail_json: string | null }> =>
  hub.hub.hub.db.prepare('SELECT outcome, actor_kind, detail_json FROM audit_events WHERE event = ? ORDER BY seq').all(event) as never;
const raw = (text: string): Uint8Array => new TextEncoder().encode(`Message-ID: <${text}@mail.example.test>\r\nSubject: Subject-MARKER\r\n\r\nBODY-MARKER ${text}\r\n`);
let connectionId = '';

describe('who may call the Gmail routes', () => {
  it('is owner only: no credential, a device token and an ingest token are refused on every route and Google is never called', async () => {
    const device = await deviceBearerFor(hub);
    const ingest = (await hub.call('POST', '/admin/ingest-tokens', { cookie: hub.owner.cookie, csrf: hub.owner.csrf, body: { label: 'other', scopes: ['ingest:mail'] } })).json.secret as string;
    const id = '00000000-0000-4000-8000-000000000000';
    const routes: Array<[string, string, unknown?]> = [
      ['GET', BASE], ['POST', `${BASE}/google/consent`, {}], ['GET', `${BASE}/google/consent/${'a'.repeat(32)}`], ['POST', `${BASE}/${id}/label`, { labelName: 'X' }],
      ['POST', `${BASE}/${id}/enabled`, { enabled: true }], ['POST', `${BASE}/${id}/poll`], ['DELETE', `${BASE}/${id}`],
    ];
    for (const [method, path, body] of routes) {
      expect((await hub.call(method, path, { ...(body === undefined ? {} : { body }) })).status, `${method} ${path}`).toBe(401);
      expect([401, 403], `${method} ${path} device`).toContain((await hub.call(method, path, { bearer: device, noOrigin: true, ...(body === undefined ? {} : { body }) })).status);
      expect([401, 403], `${method} ${path} ingest`).toContain((await hub.call(method, path, { bearer: ingest, noOrigin: true, ...(body === undefined ? {} : { body }) })).status);
    }
    expect(google.requests).toEqual([]);
  });

  it('answers 409 unavailable on a Hub with no connector', async () => {
    const bare = await startAuthHub({});
    try {
      const owner = await bare.signIn();
      const res = await bare.call('GET', BASE, { cookie: owner.cookie, csrf: owner.csrf });
      expect([res.status, res.json.error.reason]).toEqual([409, 'unavailable']);
    } finally { await bare.close(); }
  });
});

describe('linking and polling', () => {
  it('lists nothing at first, with the Google client state and the redirect URI to register', async () => {
    const res = await call('GET', BASE);
    expect(res.status, res.raw.body).toBe(200);
    expect(Value.Check(MailConnectionsResponse, res.json)).toBe(true);
    expect(res.json).toEqual({ connections: [], google: { client: 'ready', redirectUri: `https://hub.example.test${HUB_SAVESPHERE_GMAIL_CALLBACK_PATH}` }, defaultLabel: 'SaveSphere', pollIntervalMinutes: 5 });
    expect(res.raw.headers['cache-control']).toBe('no-store');
  });

  it('starts one consent (read-only scope), the cross-site callback links the account session-less, and the status says so', async () => {
    const started = await call('POST', `${BASE}/google/consent`, { labelName: 'SaveSphere' });
    expect(started.raw.body).not.toContain('not valid');
    expect(started.status, started.raw.body).toBe(200);
    expect(Value.Check(GmailConsentStart, started.json)).toBe(true);
    const url = new URL(started.json.authorizationUrl as string);
    expect(url.searchParams.get('scope')).toBe('https://www.googleapis.com/auth/gmail.readonly');
    const state = url.searchParams.get('state')!;
    const waiting = await call('GET', `${BASE}/google/consent/${started.json.pendingId as string}`);
    expect(waiting.json).toEqual({ state: 'waiting', reason: null, connectionId: null });

    const port = hub.hub.port;
    const pem = hub.hub.tls.certPem;
    // A cross-site navigation is refused unless a consent waits; one that carries cookies has them stripped.
    const wrong = await request(port, pem, `${HUB_SAVESPHERE_GMAIL_CALLBACK_PATH}?code=code-ok&state=wrong`, { method: 'GET', headers: CROSS_NAV });
    expect(wrong.status).toBe(400);
    expect(wrong.body).toContain('no longer valid');
    const answer = await request(port, pem, `${HUB_SAVESPHERE_GMAIL_CALLBACK_PATH}?code=code-ok&state=${state}`, { method: 'GET', headers: { ...CROSS_NAV, cookie: 'dude_session=abc', authorization: 'Bearer abc' } });
    expect(answer.status).toBe(200);
    expect(answer.headers['cache-control']).toBe('no-store');
    expect(answer.body).toContain('Gmail is linked');
    expect(answer.body).not.toContain(state);
    expect(answer.body).not.toMatch(/<script/i);
    // Spent: the exemption is gone again.
    expect((await request(port, pem, `${HUB_SAVESPHERE_GMAIL_CALLBACK_PATH}?code=code-ok&state=${state}`, { method: 'GET', headers: CROSS_NAV })).status).toBe(403);

    const status = await call('GET', `${BASE}/google/consent/${started.json.pendingId as string}`);
    expect(Value.Check(GmailConsentStatus, status.json)).toBe(true);
    expect(status.json).toMatchObject({ state: 'authorized', reason: null });
    connectionId = status.json.connectionId as string;
    expect(connectionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(tokens.get(connectionId)).toBe(FAKE_REFRESH_TOKEN);
    expect(hubAudit('savesphere.mail-connection-changed')).toHaveLength(1);
    const list = await call('GET', BASE);
    expect(Value.Check(MailConnectionsResponse, list.json)).toBe(true);
    expect(list.json.connections).toHaveLength(1);
  });

  it('Poll now captures the labelled thread, answers counts only and writes the audit rows', async () => {
    google.addMessage({ id: 'gm1', threadId: 'th1', labelIds: ['INBOX', 'Label_7'], raw: raw('one') });
    google.addMessage({ id: 'gm2', threadId: 'th1', labelIds: ['INBOX'], raw: raw('two') });
    const res = await call('POST', `${BASE}/${connectionId}/poll`);
    expect(res.status, res.raw.body).toBe(200);
    expect(Value.Check(MailConnectionPollResponse, res.json)).toBe(true);
    expect(res.json.outcome).toBe('ok');
    expect(res.json.counts).toMatchObject({ mode: 'initial', captured: 2 });
    expect(Number((hub.sdb.db.prepare('SELECT COUNT(*) AS n FROM mail_messages').get() as { n: number }).n)).toBe(2);
    const audits = hubAudit('savesphere.mail-connector-polled');
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ outcome: 'success', actor_kind: 'owner' });
    expect(JSON.parse(audits[0]!.detail_json!)).toMatchObject({ connection: connectionId, captured: 2, trigger: 'owner' });
    for (const call of google.gmailRequests()) expect(call.method).toBe('GET');
  });

  it('sets the label and pauses polling (no step-up for pausing), and refuses an invalid label or an unknown connection', async () => {
    const label = await call('POST', `${BASE}/${connectionId}/label`, { labelName: 'Other' });
    expect(label.status, label.raw.body).toBe(200);
    expect(Value.Check(MailConnection, label.json)).toBe(true);
    expect(label.json).toMatchObject({ labelName: 'Other', state: 'never-polled' });
    expect((await call('POST', `${BASE}/${connectionId}/label`, { labelName: 'bad\nlabel' })).status).toBe(400);
    const paused = await call('POST', `${BASE}/${connectionId}/enabled`, { enabled: false });
    expect(paused.json.enabled).toBe(false);
    expect((await call('POST', `${BASE}/${connectionId}/poll`)).json.outcome).toBe('disabled');
    const missing = await call('POST', `${BASE}/00000000-0000-4000-8000-000000000000/poll`);
    expect(missing.status).toBe(404);
    await call('POST', `${BASE}/${connectionId}/enabled`, { enabled: true });
  });
});

describe('step-up and removal', () => {
  it('consent start, label change and removal need a recent step-up; nothing happens without it', async () => {
    hub.clock.t += STEP_UP_WINDOW_MS + 1;
    const before = google.requests.length;
    for (const [method, path, body] of [['POST', `${BASE}/google/consent`, {}], ['POST', `${BASE}/${connectionId}/label`, { labelName: 'X' }], ['DELETE', `${BASE}/${connectionId}`, undefined]] as const) {
      const res = await call(method, path, body);
      expect([res.status, res.json.error.code], `${method} ${path}`).toEqual([403, 'step-up-required']);
    }
    expect(google.requests.length).toBe(before);
    expect(tokens.has(connectionId)).toBe(true);
    const stepped = await hub.call('POST', '/auth/step-up', { cookie: hub.owner.cookie, csrf: hub.owner.csrf, body: { password: PASSWORD } });
    expect(stepped.status, stepped.raw.body).toBe(200);
    session = { cookie: cookieValueOf(stepped.setCookie), csrf: stepped.json.csrfToken as string };
  });

  it('removing deletes the stored token, revokes it at Google and keeps the captured notes', async () => {
    const res = await call('DELETE', `${BASE}/${connectionId}`);
    expect(res.status, res.raw.body).toBe(200);
    expect(Value.Check(MailConnectionRemoveResponse, res.json)).toBe(true);
    expect(res.json).toEqual({ removed: true, revoked: true });
    expect(tokens.size).toBe(0);
    expect(google.revoked).toEqual([FAKE_REFRESH_TOKEN]);
    expect((await call('GET', BASE)).json.connections).toEqual([]);
    expect(Number((hub.sdb.db.prepare('SELECT COUNT(*) AS n FROM mail_messages').get() as { n: number }).n)).toBe(2);
    expect(hubAudit('savesphere.mail-connection-changed').map((r) => JSON.parse(r.detail_json!).change)).toEqual(['linked', 'label-changed', 'disabled', 'enabled', 'removed']);
  });
});

describe('nothing sensitive leaks', () => {
  it('no token, client secret, address, subject or body reaches a log line, an audit row or the outbox', () => {
    const audits = JSON.stringify([hubAudit('savesphere.mail-connection-changed'), hubAudit('savesphere.mail-connector-polled'), hub.sdb.db.prepare('SELECT * FROM audit_outbox').all()]);
    const logs = logLines.join('\n');
    for (const secret of [FAKE_REFRESH_TOKEN, FAKE_ACCESS_TOKEN, FAKE_CLIENT_SECRET, ADDRESS, 'owner@', 'Subject-MARKER', 'BODY-MARKER', 'Marker error text']) {
      expect(audits, secret).not.toContain(secret);
      expect(logs, secret).not.toContain(secret);
    }
    expect(HUB_AUDIT_EVENTS).toContain('savesphere.mail-connection-changed');
    expect(HUB_AUDIT_EVENTS).toContain('savesphere.mail-connector-polled');
  });
});
