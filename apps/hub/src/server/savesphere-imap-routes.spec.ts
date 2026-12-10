import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Value } from 'typebox/value';
import { HUB_AUDIT_EVENTS, ImapConnection, ImapConnectionPollResponse, ImapConnectionRemoveResponse, ImapConnectionsResponse, ImapFoldersResponse, SAVESPHERE_ERROR_REASONS } from '@dude-devtools/contracts/hub';
import { FakeImapServer } from '../savesphere/mail/imap/fake-imap-server.js';
import { parsedMail } from '../savesphere/mail/mail-fixtures.js';
import type { MailParser } from '../savesphere/mail/mail-parser.js';
import { STEP_UP_WINDOW_MS } from '../auth/sessions.js';
import { PASSWORD, cookieValueOf, startAuthHub } from './auth-test-helpers.js';
import type { ApiResult } from './auth-test-helpers.js';
import { hubLoggerOptions } from './logger.js';
import { deviceBearerFor, startUploadHub } from './uploads-test-helpers.js';
import type { UploadHub } from './uploads-test-helpers.js';

/**
 * The IMAP connector routes (32-SS3, Milestone 909, PD-192) against the real Hub with a FAKE IMAP server on a loopback socket (TLS with a throwaway certificate; no network): who may call each route (the owner
 * only), step-up on creating, changing the folder and removing, the login tested before anything is stored, a poll that captures, and that the app password, the user name and the server's words reach no log
 * line, audit row, response or error.
 */
const BASE = '/savesphere/mail/connections/imap';

const parse: MailParser = async (raw) => {
  const text = new TextDecoder().decode(raw);
  const id = /^Message-ID: <([^>]*)>/m.exec(text)?.[1] ?? null;
  const body = text.split('\r\n\r\n')[1]?.trim() ?? '';
  return { ok: true, mail: parsedMail({ messageId: id, subject: 'Subject-MARKER', text: body, body: { kind: 'plain', value: body } }) };
};

const logLines: string[] = [];
const server = new FakeImapServer({ mode: 'tls' });
const passwords = new Map<string, string>();
let hub: UploadHub;
let session: { cookie: string; csrf: string };

beforeAll(async () => {
  await server.start();
  hub = await startUploadHub({
    saveSphere: true,
    mail: { parse },
    imap: {
      ca: server.certPem, timeouts: { connect: 4000, greeting: 4000, socket: 4000 },
      secrets: { getPassword: (id) => passwords.get(id) ?? null, putPassword: (id, p) => { passwords.set(id, p); }, deletePassword: (id) => passwords.delete(id) },
    },
    rateLimit: { flood: { perMinute: 6_000_000, burst: 1_000_000 } },
    logger: hubLoggerOptions({ write: (chunk: string) => { logLines.push(chunk); } }, { DUDE_HUB_LOG_LEVEL: 'trace' }),
  });
  session = hub.owner;
});
afterAll(async () => { await hub.close(); await server.stop(); });

const call = (method: string, path: string, body?: unknown, who: { cookie: string; csrf: string } = session): Promise<ApiResult> =>
  hub.call(method, path, { cookie: who.cookie, csrf: who.csrf, ...(body === undefined ? {} : { body }) });
const hubAudit = (event: string): Array<{ outcome: string; actor_kind: string; detail_json: string | null }> =>
  hub.hub.hub.db.prepare('SELECT outcome, actor_kind, detail_json FROM audit_events WHERE event = ? ORDER BY seq').all(event) as never;
const create = (extra: Record<string, unknown> = {}): Promise<ApiResult> =>
  call('POST', BASE, { host: '127.0.0.1', port: server.port, security: 'tls', username: server.user, password: server.password, includeExisting: true, ...extra });
const raw = (text: string): string => `Message-ID: <${text}@mail.example.test>\r\nSubject: Subject-MARKER\r\n\r\nBODY-MARKER ${text}\r\n`;
let connectionId = '';

describe('who may call the IMAP routes', () => {
  it('is owner only: no credential, a device token and an ingest token are refused on every route and the server is never contacted', async () => {
    const device = await deviceBearerFor(hub);
    const ingest = (await hub.call('POST', '/admin/ingest-tokens', { cookie: hub.owner.cookie, csrf: hub.owner.csrf, body: { label: 'other', scopes: ['ingest:mail'] } })).json.secret as string;
    const id = '00000000-0000-4000-8000-000000000000';
    const routes: Array<[string, string, unknown?]> = [
      ['GET', BASE], ['POST', BASE, { host: '127.0.0.1', port: server.port, security: 'tls', username: 'u', password: 'p' }], ['GET', `${BASE}/${id}/folders`], ['POST', `${BASE}/${id}/folder`, { folder: 'INBOX' }],
      ['POST', `${BASE}/${id}/enabled`, { enabled: true }], ['POST', `${BASE}/${id}/poll`], ['DELETE', `${BASE}/${id}`],
    ];
    for (const [method, path, body] of routes) {
      expect((await hub.call(method, path, { ...(body === undefined ? {} : { body }) })).status, `${method} ${path}`).toBe(401);
      expect([401, 403], `${method} ${path} device`).toContain((await hub.call(method, path, { bearer: device, noOrigin: true, ...(body === undefined ? {} : { body }) })).status);
      expect([401, 403], `${method} ${path} ingest`).toContain((await hub.call(method, path, { bearer: ingest, noOrigin: true, ...(body === undefined ? {} : { body }) })).status);
    }
    expect(server.connections).toBe(0);
    expect(passwords.size).toBe(0);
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

describe('creating, listing and polling', () => {
  it('lists nothing at first, with the limits', async () => {
    const res = await call('GET', BASE);
    expect(res.status, res.raw.body).toBe(200);
    expect(Value.Check(ImapConnectionsResponse, res.json)).toBe(true);
    expect(res.json).toEqual({ connections: [], defaultFolder: 'INBOX', pollIntervalMinutes: 5, maxConnections: 5 });
    expect(res.raw.headers['cache-control']).toBe('no-store');
  });

  it('refuses a wrong password, a missing folder and a malformed body with closed reasons and stores nothing; the password is in no answer', async () => {
    const wrong = await create({ password: 'wrong TOP-SECRET-PASSWORD' });
    expect([wrong.status, wrong.json.error.reason]).toEqual([400, 'imap-auth-failed']);
    expect(wrong.raw.body).not.toContain('TOP-SECRET-PASSWORD');
    const missing = await create({ folder: 'No such folder' });
    expect([missing.status, missing.json.error.reason]).toEqual([400, 'imap-folder-not-found']);
    const forbidden = await create({ host: '169.254.169.254' });
    expect([forbidden.status, forbidden.json.error.reason]).toEqual([400, 'imap-host-unreachable']);
    for (const bad of [{ host: 'http://imap.example.net' }, { port: 0 }, { security: 'none' }, { password: 'has\nnewline TOP-SECRET-PASSWORD' }, { password: '' }, { extra: 1 }, { username: 'u'.repeat(300) }]) {
      const res = await create(bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(res.raw.body).not.toContain('TOP-SECRET-PASSWORD');
    }
    expect(passwords.size).toBe(0);
    expect((await call('GET', BASE)).json.connections).toEqual([]);
    for (const reason of ['imap-auth-failed', 'imap-tls-failed', 'imap-host-unreachable', 'imap-folder-not-found', 'imap-rate-limited']) expect(SAVESPHERE_ERROR_REASONS).toContain(reason);
  });

  it('tests the login, stores the password only in the secret store, and answers the connection with a masked user name', async () => {
    server.add(raw('one'));
    server.add(raw('two'));
    const res = await create();
    expect(res.status, res.raw.body).toBe(200);
    expect(Value.Check(ImapConnection, res.json)).toBe(true);
    expect(res.json).toMatchObject({ provider: 'imap', host: '127.0.0.1', security: 'tls', usernameHint: 'o***@example.test', folder: 'INBOX', enabled: true, state: 'never-polled' });
    expect(res.raw.body).not.toContain(server.password);
    expect(res.raw.body).not.toContain(server.user);
    connectionId = res.json.id as string;
    expect(passwords.get(connectionId)).toBe(server.password);
    expect(Value.Check(ImapConnectionsResponse, (await call('GET', BASE)).json)).toBe(true);
    expect(hubAudit('savesphere.mail-connection-changed').map((r) => JSON.parse(r.detail_json!))).toEqual([expect.objectContaining({ provider: 'imap', change: 'linked', hostClass: 'private' })]);
  });

  it('polls now: captures the two messages, reports counts, and the second poll is quiet', async () => {
    const res = await call('POST', `${BASE}/${connectionId}/poll`);
    expect(res.status, res.raw.body).toBe(200);
    expect(Value.Check(ImapConnectionPollResponse, res.json)).toBe(true);
    expect(res.json).toMatchObject({ outcome: 'ok', counts: { mode: 'initial', captured: 2, duplicates: 0, skipped: 0 }, connection: { state: 'ok' } });
    expect(Number((hub.sdb.db.prepare('SELECT COUNT(*) AS n FROM mail_messages').get() as { n: number }).n)).toBe(2);
    const again = await call('POST', `${BASE}/${connectionId}/poll`);
    expect(again.json).toMatchObject({ outcome: 'ok', counts: { mode: 'incremental', captured: 0 } });
    const audits = hubAudit('savesphere.mail-connector-polled');
    expect(audits).toHaveLength(1);
    expect(JSON.parse(audits[0]!.detail_json!)).toMatchObject({ provider: 'imap', connection: connectionId, outcome: 'ok', captured: 2 });
    expect((await call('POST', `${BASE}/00000000-0000-4000-8000-000000000000/poll`)).status).toBe(404);
  });

  it('lists the folders, pauses and resumes, and changes the folder after testing it', async () => {
    server.addFolder('Receipts');
    server.add(raw('receipt'), 'Receipts');
    const folders = await call('GET', `${BASE}/${connectionId}/folders`);
    expect(folders.status, folders.raw.body).toBe(200);
    expect(Value.Check(ImapFoldersResponse, folders.json)).toBe(true);
    expect((folders.json.folders as Array<{ path: string }>).map((f) => f.path).sort()).toEqual(['INBOX', 'Receipts']);
    expect((await call('POST', `${BASE}/${connectionId}/enabled`, { enabled: false })).json).toMatchObject({ enabled: false });
    expect((await call('POST', `${BASE}/${connectionId}/poll`)).json).toMatchObject({ outcome: 'disabled', counts: null });
    expect((await call('POST', `${BASE}/${connectionId}/enabled`, { enabled: true })).json).toMatchObject({ enabled: true });
    const missing = await call('POST', `${BASE}/${connectionId}/folder`, { folder: 'Nope' });
    expect([missing.status, missing.json.error.reason]).toEqual([400, 'imap-folder-not-found']);
    const moved = await call('POST', `${BASE}/${connectionId}/folder`, { folder: 'Receipts' });
    expect(moved.status, moved.raw.body).toBe(200);
    expect(moved.json).toMatchObject({ folder: 'Receipts', state: 'never-polled' });
    expect((await call('POST', `${BASE}/${connectionId}/poll`)).json).toMatchObject({ outcome: 'ok', counts: { mode: 'initial', captured: 1 } });
  });
});

describe('step-up and removal', () => {
  it('creating, changing the folder and removing need a recent step-up; listing, pause and poll do not', async () => {
    hub.clock.t += STEP_UP_WINDOW_MS + 1;
    const connections = server.connections;
    for (const [method, path, body] of [
      ['POST', BASE, { host: '127.0.0.1', port: server.port, security: 'tls', username: 'u', password: 'p' }], ['POST', `${BASE}/${connectionId}/folder`, { folder: 'INBOX' }], ['DELETE', `${BASE}/${connectionId}`, undefined],
    ] as const) {
      const res = await call(method, path, body);
      expect([res.status, res.json.error.code], `${method} ${path}`).toEqual([403, 'step-up-required']);
    }
    expect(server.connections).toBe(connections);
    expect(passwords.has(connectionId)).toBe(true);
    expect((await call('GET', BASE)).status).toBe(200);
    expect((await call('GET', `${BASE}/${connectionId}/folders`)).status).toBe(200);
    expect((await call('POST', `${BASE}/${connectionId}/enabled`, { enabled: true })).status).toBe(200);
    expect((await call('POST', `${BASE}/${connectionId}/poll`)).status).toBe(200);
    const stepped = await hub.call('POST', '/auth/step-up', { cookie: hub.owner.cookie, csrf: hub.owner.csrf, body: { password: PASSWORD } });
    expect(stepped.status, stepped.raw.body).toBe(200);
    session = { cookie: cookieValueOf(stepped.setCookie), csrf: stepped.json.csrfToken as string };
  });

  it('removing deletes the stored password and keeps the captured notes', async () => {
    const res = await call('DELETE', `${BASE}/${connectionId}`);
    expect(res.status, res.raw.body).toBe(200);
    expect(Value.Check(ImapConnectionRemoveResponse, res.json)).toBe(true);
    expect(res.json).toEqual({ removed: true });
    expect(passwords.size).toBe(0);
    expect((await call('GET', BASE)).json.connections).toEqual([]);
    expect(Number((hub.sdb.db.prepare('SELECT COUNT(*) AS n FROM mail_messages').get() as { n: number }).n)).toBe(3);
    expect(hubAudit('savesphere.mail-connection-changed').map((r) => JSON.parse(r.detail_json!).change)).toEqual(['linked', 'disabled', 'enabled', 'folder-changed', 'enabled', 'removed']);
  });

  it('the server was only ever read: no mutating command, EXAMINE only, BODY.PEEK only', () => {
    expect(server.mutatingCommands).toEqual([]);
    expect(server.commands).toContain('EXAMINE');
    expect(server.lines.filter((l) => /BODY/.test(l)).every((l) => l.includes('BODY.PEEK[]') && !/BODY\[/.test(l))).toBe(true);
  });
});

describe('nothing sensitive leaks', () => {
  it('no password, user name, subject or body reaches a log line, an audit row or the outbox', () => {
    const audits = JSON.stringify([hubAudit('savesphere.mail-connection-changed'), hubAudit('savesphere.mail-connector-polled'), hub.sdb.db.prepare('SELECT * FROM audit_outbox').all(), hub.sdb.db.prepare('SELECT * FROM jobs').all()]);
    const logs = logLines.join('\n');
    for (const secret of [server.password, 'TOP-SECRET-PASSWORD', server.user, 'owner@', 'Subject-MARKER', 'BODY-MARKER', 'AUTHENTICATIONFAILED']) {
      expect(audits, secret).not.toContain(secret);
      expect(logs, secret).not.toContain(secret);
    }
    expect(HUB_AUDIT_EVENTS).toContain('savesphere.mail-connection-changed');
    expect(HUB_AUDIT_EVENTS).toContain('savesphere.mail-connector-polled');
  });
});
