import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Value } from 'typebox/value';
import {
  GRAPH_CONSUMER_TENANT_ID, GraphConnection, GraphConnectionPollResponse, GraphConnectionRemoveResponse, GraphConnectionsResponse, GraphConsentStart, GraphConsentStatus, GraphFoldersResponse, HUB_AUDIT_EVENTS,
  HUB_SAVESPHERE_GRAPH_CALLBACK_PATH,
} from '@dude-devtools/contracts/hub';
import { FAKE_GRAPH_ACCESS_MARKER, FAKE_GRAPH_REFRESH_TOKEN, FakeGraph } from '../savesphere/mail/graph/fake-graph.js';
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
 * The Microsoft Graph connector routes (32-SS3, Milestone 908, PD-192) against the real Hub with a FAKE Microsoft identity platform and Graph (no network): who may call each route, step-up, the employer
 * acknowledgement, the consent and its session-less callback (the cross-site exemption only while a consent waits), a poll that captures, the closed Teams refusal for a personal account, and that no token,
 * address or subject reaches a log line, an audit row or a response.
 */
const BASE = '/savesphere/mail/connections/microsoft';
const CROSS_NAV = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
const CLIENT_ID = '22222222-3333-4444-5555-666666666666';
const ADDRESS = 'owner@example.test';

const parse: MailParser = async (raw) => {
  const text = new TextDecoder().decode(raw);
  const id = /^Message-ID: <([^>]*)>/m.exec(text)?.[1] ?? null;
  const body = text.split('\r\n\r\n')[1]?.trim() ?? '';
  return { ok: true, mail: parsedMail({ messageId: id, subject: 'Subject-MARKER', text: body, body: { kind: 'plain', value: body } }) };
};

const logLines: string[] = [];
const graph = new FakeGraph();
graph.email = ADDRESS;
graph.tenantId = GRAPH_CONSUMER_TENANT_ID;
const tokens = new Map<string, string>();
let hub: UploadHub;
let session: { cookie: string; csrf: string };

beforeAll(async () => {
  hub = await startUploadHub({
    saveSphere: true,
    mail: { parse },
    graph: {
      origin: () => 'https://hub.example.test', fetch: graph.fetch, sleep: () => Promise.resolve(), random: () => 0,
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

describe('who may call the Microsoft routes', () => {
  it('is owner only: no credential, a device token and an ingest token are refused on every route and Microsoft is never called', async () => {
    const device = await deviceBearerFor(hub);
    const ingest = (await hub.call('POST', '/admin/ingest-tokens', { cookie: hub.owner.cookie, csrf: hub.owner.csrf, body: { label: 'other', scopes: ['ingest:mail'] } })).json.secret as string;
    const id = '00000000-0000-4000-8000-000000000000';
    const routes: Array<[string, string, unknown?]> = [
      ['GET', BASE], ['POST', `${BASE}/consent`, { clientId: CLIENT_ID, authority: 'consumers' }], ['GET', `${BASE}/consent/${'a'.repeat(32)}`], ['GET', `${BASE}/${id}/folders`],
      ['POST', `${BASE}/${id}/watch`, { folderId: 'inbox', category: null }], ['POST', `${BASE}/${id}/teams`, { enabled: false }], ['POST', `${BASE}/${id}/enabled`, { enabled: true }],
      ['POST', `${BASE}/${id}/poll`], ['DELETE', `${BASE}/${id}`],
    ];
    for (const [method, path, body] of routes) {
      expect((await hub.call(method, path, { ...(body === undefined ? {} : { body }) })).status, `${method} ${path}`).toBe(401);
      expect([401, 403], `${method} ${path} device`).toContain((await hub.call(method, path, { bearer: device, noOrigin: true, ...(body === undefined ? {} : { body }) })).status);
      expect([401, 403], `${method} ${path} ingest`).toContain((await hub.call(method, path, { bearer: ingest, noOrigin: true, ...(body === undefined ? {} : { body }) })).status);
    }
    expect(graph.requests).toEqual([]);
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

describe('employer policy and Teams', () => {
  it('refuses an employer authority without the acknowledgement, with a closed reason, and starts nothing', async () => {
    const res = await call('POST', `${BASE}/consent`, { clientId: CLIENT_ID, authority: 'organizations' });
    expect([res.status, res.json.error.reason]).toEqual([400, 'employer-policy-unacknowledged']);
    const teams = await call('POST', `${BASE}/consent`, { clientId: CLIENT_ID, authority: 'consumers', teams: true });
    expect([teams.status, teams.json.error.reason]).toEqual([400, 'teams-not-supported']);
    const bad = await call('POST', `${BASE}/consent`, { clientId: 'not a guid', authority: 'consumers' });
    expect(bad.status).toBe(400);
    expect(graph.requests).toEqual([]);
  });
});

describe('linking and polling', () => {
  it('lists nothing at first, with the redirect URI to register', async () => {
    const res = await call('GET', BASE);
    expect(res.status, res.raw.body).toBe(200);
    expect(Value.Check(GraphConnectionsResponse, res.json)).toBe(true);
    expect(res.json).toEqual({ connections: [], redirectUri: `https://hub.example.test${HUB_SAVESPHERE_GRAPH_CALLBACK_PATH}`, defaultFolder: 'inbox', pollIntervalMinutes: 5, maxConnections: 5 });
    expect(res.raw.headers['cache-control']).toBe('no-store');
  });

  it('starts one consent, the cross-site callback links the account session-less, and the status says so', async () => {
    const started = await call('POST', `${BASE}/consent`, { clientId: CLIENT_ID, authority: 'consumers', folderId: 'AAMk-receipts' });
    expect(started.status, started.raw.body).toBe(200);
    expect(Value.Check(GraphConsentStart, started.json)).toBe(true);
    const url = new URL(started.json.authorizationUrl as string);
    expect(url.searchParams.get('scope')).not.toContain('Chat.Read');
    expect(url.searchParams.get('scope')).toContain('Mail.Read');
    const state = url.searchParams.get('state')!;
    expect((await call('GET', `${BASE}/consent/${started.json.pendingId as string}`)).json).toEqual({ state: 'waiting', reason: null, connectionId: null });

    const port = hub.hub.port;
    const pem = hub.hub.tls.certPem;
    const wrong = await request(port, pem, `${HUB_SAVESPHERE_GRAPH_CALLBACK_PATH}?code=code-ok&state=wrong`, { method: 'GET', headers: CROSS_NAV });
    expect(wrong.status).toBe(400);
    expect(wrong.body).toContain('no longer valid');
    const answer = await request(port, pem, `${HUB_SAVESPHERE_GRAPH_CALLBACK_PATH}?code=code-ok&state=${state}&session_state=abc&client_info=def`, {
      method: 'GET', headers: { ...CROSS_NAV, cookie: 'dude_session=abc', authorization: 'Bearer abc' },
    });
    expect(answer.status).toBe(200);
    expect(answer.headers['cache-control']).toBe('no-store');
    expect(answer.body).toContain('Microsoft is linked');
    expect(answer.body).not.toContain(state);
    expect(answer.body).not.toMatch(/<script/i);
    expect((await request(port, pem, `${HUB_SAVESPHERE_GRAPH_CALLBACK_PATH}?code=code-ok&state=${state}`, { method: 'GET', headers: CROSS_NAV })).status).toBe(403);

    const status = await call('GET', `${BASE}/consent/${started.json.pendingId as string}`);
    expect(Value.Check(GraphConsentStatus, status.json)).toBe(true);
    expect(status.json).toMatchObject({ state: 'authorized', reason: null });
    connectionId = status.json.connectionId as string;
    expect(tokens.get(connectionId)).toBe(FAKE_GRAPH_REFRESH_TOKEN);
    expect(hubAudit('savesphere.mail-connection-changed')).toHaveLength(1);
    const list = await call('GET', BASE);
    expect(Value.Check(GraphConnectionsResponse, list.json)).toBe(true);
    expect(list.json.connections).toHaveLength(1);
    expect(list.json.connections[0]).toMatchObject({ accountKind: 'personal', teamsAvailable: false, folderId: 'AAMk-receipts' });
  });

  it('an administrator refusal on the callback is a closed failure and links nothing', async () => {
    const started = await call('POST', `${BASE}/consent`, { clientId: CLIENT_ID, authority: 'organizations', acknowledgedEmployerPolicy: true });
    const state = new URL(started.json.authorizationUrl as string).searchParams.get('state')!;
    const answer = await request(hub.hub.port, hub.hub.tls.certPem, `${HUB_SAVESPHERE_GRAPH_CALLBACK_PATH}?error=access_denied&error_description=${encodeURIComponent('AADSTS90094: admin approval needed')}&state=${state}`, {
      method: 'GET', headers: CROSS_NAV,
    });
    expect(answer.status).toBe(400);
    const status = await call('GET', `${BASE}/consent/${started.json.pendingId as string}`);
    expect(status.json).toMatchObject({ state: 'failed', reason: 'admin-consent-required' });
    expect(((await call('GET', BASE)).json.connections as unknown[]).length).toBe(1);
  });

  it('Poll now captures the folder, answers counts only and writes the audit rows; the folders route lists the mailbox', async () => {
    graph.addMessage({ folderId: 'AAMk-receipts', raw: raw('one') });
    graph.addMessage({ folderId: 'AAMk-receipts', raw: raw('two') });
    const res = await call('POST', `${BASE}/${connectionId}/poll`);
    expect(res.status, res.raw.body).toBe(200);
    expect(Value.Check(GraphConnectionPollResponse, res.json)).toBe(true);
    expect(res.json.outcome).toBe('ok');
    expect(res.json.counts).toMatchObject({ mode: 'initial', captured: 2 });
    expect(Number((hub.sdb.db.prepare('SELECT COUNT(*) AS n FROM mail_messages').get() as { n: number }).n)).toBe(2);
    const audits = hubAudit('savesphere.mail-connector-polled');
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ outcome: 'success', actor_kind: 'owner' });
    expect(JSON.parse(audits[0]!.detail_json!)).toMatchObject({ provider: 'microsoft', connection: connectionId, captured: 2, trigger: 'owner' });
    for (const r of graph.graphRequests()) expect(r.method).toBe('GET');

    const folders = await call('GET', `${BASE}/${connectionId}/folders`);
    expect(folders.status, folders.raw.body).toBe(200);
    expect(Value.Check(GraphFoldersResponse, folders.json)).toBe(true);
    expect((folders.json.folders as Array<{ name: string }>).map((f) => f.name)).toEqual(['Inbox', 'Archive', 'Receipts']);
  });

  it('sets the watch, refuses Teams for a personal account, pauses without step-up, and refuses an invalid watch or an unknown connection', async () => {
    const watch = await call('POST', `${BASE}/${connectionId}/watch`, { folderId: null, category: 'Keep' });
    expect(watch.status, watch.raw.body).toBe(200);
    expect(Value.Check(GraphConnection, watch.json)).toBe(true);
    expect(watch.json).toMatchObject({ folderId: null, category: 'Keep', state: 'never-polled' });
    expect((await call('POST', `${BASE}/${connectionId}/watch`, { folderId: null, category: null })).status).toBe(400);
    expect((await call('POST', `${BASE}/${connectionId}/watch`, { folderId: 'bad id', category: null })).status).toBe(400);
    const teams = await call('POST', `${BASE}/${connectionId}/teams`, { enabled: true });
    expect([teams.status, teams.json.error.reason]).toEqual([400, 'teams-not-supported']);
    const paused = await call('POST', `${BASE}/${connectionId}/enabled`, { enabled: false });
    expect(paused.json.enabled).toBe(false);
    expect((await call('POST', `${BASE}/${connectionId}/poll`)).json.outcome).toBe('disabled');
    expect((await call('POST', `${BASE}/00000000-0000-4000-8000-000000000000/poll`)).status).toBe(404);
    await call('POST', `${BASE}/${connectionId}/enabled`, { enabled: true });
  });
});

describe('step-up and removal', () => {
  it('consent start, watch change, the Teams toggle and removal need a recent step-up; pause and poll do not', async () => {
    hub.clock.t += STEP_UP_WINDOW_MS + 1;
    const before = graph.requests.length;
    for (const [method, path, body] of [
      ['POST', `${BASE}/consent`, { clientId: CLIENT_ID, authority: 'consumers' }], ['POST', `${BASE}/${connectionId}/watch`, { folderId: 'inbox', category: null }],
      ['POST', `${BASE}/${connectionId}/teams`, { enabled: false }], ['DELETE', `${BASE}/${connectionId}`, undefined],
    ] as const) {
      const res = await call(method, path, body);
      expect([res.status, res.json.error.code], `${method} ${path}`).toEqual([403, 'step-up-required']);
    }
    expect(graph.requests.length).toBe(before);
    expect(tokens.has(connectionId)).toBe(true);
    expect((await call('POST', `${BASE}/${connectionId}/enabled`, { enabled: true })).status).toBe(200);
    expect((await call('POST', `${BASE}/${connectionId}/poll`)).status).toBe(200);
    const stepped = await hub.call('POST', '/auth/step-up', { cookie: hub.owner.cookie, csrf: hub.owner.csrf, body: { password: PASSWORD } });
    expect(stepped.status, stepped.raw.body).toBe(200);
    session = { cookie: cookieValueOf(stepped.setCookie), csrf: stepped.json.csrfToken as string };
  });

  it('removing deletes the stored token and keeps the captured notes', async () => {
    const res = await call('DELETE', `${BASE}/${connectionId}`);
    expect(res.status, res.raw.body).toBe(200);
    expect(Value.Check(GraphConnectionRemoveResponse, res.json)).toBe(true);
    expect(res.json).toEqual({ removed: true });
    expect(tokens.size).toBe(0);
    expect((await call('GET', BASE)).json.connections).toEqual([]);
    expect(Number((hub.sdb.db.prepare('SELECT COUNT(*) AS n FROM mail_messages').get() as { n: number }).n)).toBe(2);
    const audits = hubAudit('savesphere.mail-connection-changed');
    expect(audits.filter((r) => r.outcome === 'failure')).toHaveLength(1); // the refused administrator consent
    expect(audits.filter((r) => r.outcome !== 'failure').map((r) => JSON.parse(r.detail_json!).change)).toEqual(['linked', 'watch-changed', 'disabled', 'enabled', 'enabled', 'removed']);
  });
});

describe('nothing sensitive leaks', () => {
  it('no token, address, subject or body reaches a log line, an audit row or the outbox', () => {
    const audits = JSON.stringify([hubAudit('savesphere.mail-connection-changed'), hubAudit('savesphere.mail-connector-polled'), hub.sdb.db.prepare('SELECT * FROM audit_outbox').all()]);
    const logs = logLines.join('\n');
    for (const secret of [FAKE_GRAPH_REFRESH_TOKEN, FAKE_GRAPH_ACCESS_MARKER, ...graph.issuedRefreshTokens, ...graph.issuedAccessTokens, ADDRESS, 'owner@', 'Subject-MARKER', 'BODY-MARKER']) {
      expect(audits, secret).not.toContain(secret);
      expect(logs, secret).not.toContain(secret);
    }
    expect(HUB_AUDIT_EVENTS).toContain('savesphere.mail-connection-changed');
    expect(HUB_AUDIT_EVENTS).toContain('savesphere.mail-connector-polled');
  });
});
