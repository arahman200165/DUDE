import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Value } from 'typebox/value';
import {
  HUB_AUDIT_EVENTS, MAIL_DROP_REASONS, MAIL_INGEST_MAX_BYTES, MailAllowlistResponse, MailIngestResponse, MailSettingsResponse,
} from '@dude-devtools/contracts/hub';
import { noteStateToMarkdown } from '@dude-devtools/savesphere-doc';
import { STEP_UP_WINDOW_MS } from '../auth/sessions.js';
import { PNG_BYTES, multipartMessage, parsedMail, textMessage } from '../savesphere/mail/mail-fixtures.js';
import type { DkimVerdict } from '../savesphere/mail/mail-auth.js';
import { createMailParser } from '../savesphere/mail/mail-parser.js';
import type { MailParser } from '../savesphere/mail/mail-parser.js';
import { buildTestExtractionBundle, testExtractionCommand } from '../savesphere/processing/test-extraction-bundle.js';
import { createWorkerPool } from '../workers/worker-pool.js';
import type { WorkerPool } from '../workers/worker-pool.js';
import { PASSWORD, cookieValueOf } from './auth-test-helpers.js';
import type { ApiResult } from './auth-test-helpers.js';
import { hubLoggerOptions } from './logger.js';
import { deviceBearerFor, startUploadHub } from './uploads-test-helpers.js';
import type { UploadHub } from './uploads-test-helpers.js';

/**
 * The mail ingest route and the owner's allowlist routes (32-SS3, Milestone 905 part B, PD-192) against the real Hub: the credential matrix by scope, the Worker's headers, the 25 MiB
 * boundary, every drop reason answering 2xx, replay and Message-ID idempotency, the sender allowlist and its fail-closed default, the Worker verdict versus the Hub's DKIM, transient
 * failures, the mail rate bucket, and that no address, subject, body or token reaches a log line, an audit row or the outbox. The parser is a deterministic stand-in (the pipeline is specced
 * in `savesphere/mail/`); the last describe runs the REAL worker-pool parser through the route once.
 */
const GENEROUS = { perMinute: 6_000_000, burst: 1_000_000 };
const logLines: string[] = [];
let hub: UploadHub;
let dkimVerdict: DkimVerdict = { status: 'not-verified' };
let parseCalls = 0;
let parseMode: 'normal' | 'crash' = 'normal';

/** A stand-in for the worker-pool parser: reads the few headers the fixtures write, and obeys a marker in the text for the failure modes. */
const fakeParse: MailParser = async (raw) => {
  parseCalls += 1;
  const head = Buffer.from(raw.subarray(0, 8192)).toString('utf8');
  if (parseMode === 'crash') return { ok: false, reason: 'crashed', retryable: true };
  if (head.includes('MARK:unparseable')) return { ok: false, reason: 'unparseable', retryable: false, detail: 'EMAXNESTINGDEPTH' };
  if (head.includes('MARK:toolarge')) return { ok: false, reason: 'too-large', retryable: false };
  const header = (name: string): string | null => new RegExp(`^${name}:[ \\t]*(.*)$`, 'mi').exec(head)?.[1]?.trim() ?? null;
  const fromLine = header('From');
  const address = fromLine === null ? null : /([^<>\s]+@[^<>\s]+)/.exec(fromLine)?.[1] ?? null;
  const ids = (value: string | null): string[] => [...(value ?? '').matchAll(/<([^>]+)>/g)].map((m) => m[1]!.toLowerCase());
  const body = head.split(/\r?\n\r?\n/).slice(1).join('\n\n').trim().slice(0, 2000);
  return {
    ok: true,
    mail: parsedMail({
      from: address === null ? null : { name: '', address }, subject: header('Subject') ?? '', messageId: ids(header('Message-ID'))[0] ?? null,
      inReplyTo: ids(header('In-Reply-To'))[0] ?? null, references: ids(header('References')), text: body, body: { kind: 'plain', value: body },
    }),
  };
};

beforeAll(async () => {
  hub = await startUploadHub({
    saveSphere: true,
    mail: { parse: fakeParse, dkim: { verify: () => Promise.resolve(dkimVerdict) } },
    rateLimit: { flood: GENEROUS, read: GENEROUS, ingestToken: GENEROUS, ingestUpload: GENEROUS, ingestMail: { perMinute: 6_000, burst: 1_000 }, ingestFailure: GENEROUS },
    logger: hubLoggerOptions({ write: (chunk: string) => { logLines.push(chunk); } }, { DUDE_HUB_LOG_LEVEL: 'trace' }),
  });
});
afterAll(async () => { await hub.close(); });

let counter = 0;
const owner = (method: string, p: string, body?: unknown): Promise<ApiResult> => hub.call(method, p, { cookie: hub.owner.cookie, csrf: hub.owner.csrf, ...(body === undefined ? {} : { body }) });
const bearer = (token: string, method: string, p: string, body?: unknown): Promise<ApiResult> => hub.call(method, p, { bearer: token, noOrigin: true, ...(body === undefined ? {} : { body }) });
const count = (sql: string, ...params: Array<string | number>): number => (hub.sdb.db.prepare(sql).get(...params) as { n: number }).n;
const hubAudit = (event: string): Array<{ event: string; actor_kind: string; actor_id: string | null; outcome: string; detail_json: string }> =>
  hub.hub.hub.db.prepare('SELECT event, actor_kind, actor_id, outcome, detail_json FROM audit_events WHERE event = ? ORDER BY seq').all(event) as never;

async function mint(scopes: string[]): Promise<{ secret: string; id: string }> {
  const res = await owner('POST', '/admin/ingest-tokens', { label: 'mail suite', scopes });
  expect(res.status, res.raw.body).toBe(201);
  return { secret: res.json.secret as string, id: res.json.token.id as string };
}

interface MailResult { status: number; headers: Record<string, unknown>; json: any; body: string }
interface PostOptions { token?: string; headers?: Record<string, string>; contentType?: string; rawSize?: number | string | null; cfAuth?: string | null }

/** `POST /api/v1/ingest/mail` straight into the Fastify instance (no socket, so a 413 is read whole). */
async function post(raw: Uint8Array, options: PostOptions = {}): Promise<MailResult> {
  const headers: Record<string, string> = { host: `127.0.0.1:${hub.hub.port}`, 'content-type': options.contentType ?? 'message/rfc822' };
  if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`;
  if (options.rawSize !== null) headers['x-dude-raw-size'] = String(options.rawSize ?? raw.byteLength);
  if (options.cfAuth !== null) headers['x-dude-cf-auth'] = options.cfAuth ?? 'dmarc=pass';
  const res = await hub.hub.app.inject({ method: 'POST', url: '/api/v1/ingest/mail', payload: Buffer.from(raw), headers: { ...headers, ...options.headers } });
  let json: unknown = null;
  try { json = JSON.parse(res.body); } catch { /* not JSON */ }
  return { status: res.statusCode, headers: res.headers as Record<string, unknown>, json, body: res.body };
}

interface MsgOptions { id?: string; from?: string; subject?: string; text?: string; refs?: string; inReplyTo?: string }
const msg = (o: MsgOptions = {}): { raw: Uint8Array; id: string } => {
  const id = o.id ?? `m${Date.now().toString(36)}${(counter += 1).toString(36)}@mail.example.test`;
  return {
    id,
    raw: textMessage(o.text ?? 'We should meet on Tuesday.', {
      messageId: `<${id}>`, from: o.from ?? 'Alice Example <alice@example.test>', subject: o.subject ?? 'Plan for the week',
      ...(o.refs === undefined ? {} : { references: o.refs }), ...(o.inReplyTo === undefined ? {} : { inReplyTo: o.inReplyTo }),
    }),
  };
};
const markdownOf = (itemId: string): string => noteStateToMarkdown(hub.ss!.docs.getState(itemId).state);
const setAllowlist = async (entries: string[]): Promise<void> => {
  const res = await owner('PUT', '/savesphere/settings/mail-allowlist', { entries });
  expect(res.status, res.raw.body).toBe(200);
};
const settings = async (): Promise<Record<string, any>> => (await owner('GET', '/savesphere/settings/mail')).json;

let mailToken: string;
let mailTokenId: string;
beforeAll(async () => {
  const minted = await mint(['ingest:mail']);
  mailToken = minted.secret;
  mailTokenId = minted.id;
});

describe('POST /api/v1/ingest/mail: who may call it', () => {
  it('needs an ingest token holding ingest:mail ONLY: no credential, an owner cookie, a device token and a capture, upload or ping token are all refused, and nothing is stored', async () => {
    await setAllowlist(['alice@example.test']);
    const captureOnly = await mint(['ingest:capture']);
    const uploadOnly = await mint(['ingest:upload']);
    const pingOnly = await mint(['ingest:ping']);
    const both = await mint(['ingest:capture', 'ingest:upload']);
    const itemsBefore = count('SELECT COUNT(*) AS n FROM items');
    const { raw } = msg();
    expect((await post(raw)).status).toBe(401);
    expect((await post(raw, { token: 'dit_' + 'A'.repeat(43) })).status).toBe(401);
    // A cookie is no ingest credential: the request guard (no Origin) or the ingest check refuses it, and nothing is read.
    expect([401, 403]).toContain((await post(raw, { headers: { cookie: `__Host-dude_session=${hub.owner.cookie}`, 'x-dude-csrf': hub.owner.csrf } })).status);
    expect((await post(raw, { token: await deviceBearerFor(hub) })).status).toBe(401);
    for (const t of [captureOnly, uploadOnly, pingOnly, both]) expect([t.id, (await post(raw, { token: t.secret })).status]).toEqual([t.id, 403]);
    expect(count('SELECT COUNT(*) AS n FROM items')).toBe(itemsBefore);
    const ok = await post(raw, { token: mailToken });
    expect(ok.status, ok.body).toBe(201);
    expect(count('SELECT COUNT(*) AS n FROM items')).toBe(itemsBefore + 1);
  });

  it('an ingest:mail token reaches no other ingest route: capture, upload, ping and the origin-less owner routes all refuse it', async () => {
    const only = await mint(['ingest:mail']);
    expect((await bearer(only.secret, 'POST', '/ingest/captures', { idempotencyKey: 'k'.repeat(16), channel: 'ingest', text: 'x' })).status).toBe(403);
    expect((await bearer(only.secret, 'POST', '/ingest/uploads', { size: 3 })).status).toBe(403);
    expect((await bearer(only.secret, 'GET', '/ingest/ping')).status).toBe(403);
    for (const p of ['/savesphere/settings/mail', '/savesphere/settings/mail-allowlist', '/savesphere/items', '/admin/ingest-tokens']) {
      expect((await bearer(only.secret, 'GET', p)).status, p).toBe(401);
    }
    expect((await bearer(only.secret, 'PUT', '/savesphere/settings/mail-allowlist', { entries: ['a@example.test'] })).status).toBe(401);
  });

  it('settles the credential BEFORE reading the body: an unauthenticated 25 MiB + 1 byte message is a 401, an authenticated one a 413', async () => {
    const big = Buffer.alloc(MAIL_INGEST_MAX_BYTES + 1, 0x61);
    expect((await post(big)).status).toBe(401);
    const res = await post(big, { token: mailToken });
    expect(res.status).toBe(413);
    expect(res.json.error.code).toBe('payload-too-large');
  });
});

describe('POST /api/v1/ingest/mail: the Worker headers, the body and its limit', () => {
  it('checks x-dude-raw-size (a mismatch, a missing, a malformed or an empty body is a 400 and writes nothing) and x-dude-cf-auth (closed set)', async () => {
    const { raw } = msg();
    const itemsBefore = count('SELECT COUNT(*) AS n FROM items');
    const bad: Array<[string, PostOptions, Uint8Array]> = [
      ['mismatch +1', { rawSize: raw.byteLength + 1 }, raw], ['mismatch -1', { rawSize: raw.byteLength - 1 }, raw], ['missing', { rawSize: null }, raw], ['malformed', { rawSize: '12ab' }, raw],
      ['negative', { rawSize: '-5' }, raw], ['too wide', { rawSize: '1234567890' }, raw], ['no verdict', { cfAuth: null }, raw], ['unknown verdict', { cfAuth: 'spf=pass' }, raw],
      ['empty body', { rawSize: 0 }, new Uint8Array(0)],
    ];
    for (const [name, options, body] of bad) {
      const res = await post(body, { token: mailToken, ...options });
      expect([name, res.status], `${name}: ${res.body}`).toEqual([name, 400]);
    }
    expect(count('SELECT COUNT(*) AS n FROM items')).toBe(itemsBefore);
  });

  it('takes only message/rfc822: JSON and other types are refused and the parser never runs', async () => {
    const { raw } = msg();
    const before = parseCalls;
    for (const contentType of ['application/json', 'application/octet-stream', 'text/plain']) {
      const res = await post(raw, { token: mailToken, contentType });
      expect(res.status, contentType).toBeGreaterThanOrEqual(400);
      expect(res.status, contentType).toBeLessThan(500);
    }
    expect(parseCalls).toBe(before);
  });

  it('accepts a message of exactly 25 MiB and answers 413 for one byte more; every other route keeps its small limit', async () => {
    await setAllowlist(['alice@example.test']);
    const head = msg({ text: 'boundary' }).raw;
    const exact = Buffer.concat([head, Buffer.alloc(MAIL_INGEST_MAX_BYTES - head.byteLength, 0x20)]);
    expect(exact.byteLength).toBe(MAIL_INGEST_MAX_BYTES);
    const ok = await post(exact, { token: mailToken });
    expect([ok.status, ok.json?.result]).toEqual([201, 'accepted']);
    const over = await post(Buffer.concat([exact, Buffer.from([0x20])]), { token: mailToken });
    expect(over.status).toBe(413);
    expect(over.headers['content-type']).toContain('application/json');
    // The same token family on a JSON route is limited to 64 KiB (the upload create route here).
    const upload = await mint(['ingest:upload']);
    const res = await hub.hub.app.inject({
      method: 'POST', url: '/api/v1/ingest/uploads', payload: JSON.stringify({ size: 3, name: 'x'.repeat(70 * 1024) }),
      headers: { host: `127.0.0.1:${hub.hub.port}`, authorization: `Bearer ${upload.secret}`, 'content-type': 'application/json' },
    });
    expect(res.statusCode).toBe(413);
  });
});

describe('POST /api/v1/ingest/mail: kept and dropped mail', () => {
  it('captures an authenticated, allowed message as ONE note in the inbox (201), and a replay of its Message-ID is a 200 duplicate that adds nothing', async () => {
    await setAllowlist(['alice@example.test']);
    const { raw, id } = msg({ text: 'Replay me exactly once.' });
    const first = await post(raw, { token: mailToken });
    expect(first.status, first.body).toBe(201);
    expect(Value.Check(MailIngestResponse, first.json)).toBe(true);
    expect(first.json).toMatchObject({ result: 'accepted', reason: null, duplicate: false });
    const itemId = first.json.itemId as string;
    const row = hub.sdb.db.prepare('SELECT type, inbox_reason AS reason, source_meta AS meta FROM items WHERE id = ?').get(itemId) as { type: string; reason: string; meta: string };
    expect(row).toMatchObject({ type: 'note', reason: 'capture' });
    expect(JSON.parse(row.meta)).toMatchObject({ channel: 'mail-forward', messageId: id, mail: true });
    const markdown = markdownOf(itemId);
    expect(markdown).toContain('Replay me exactly once.');

    const tables = ['items', 'mail_messages', 'attachments', 'capture_events', 'capture_receipts'];
    const before = tables.map((t) => count(`SELECT COUNT(*) AS n FROM ${t}`));
    for (const again of [await post(raw, { token: mailToken }), await post(raw, { token: mailToken })]) {
      expect(again.status, again.body).toBe(200);
      expect(again.json).toEqual({ result: 'accepted', reason: null, duplicate: true, itemId });
    }
    // The same Message-ID forwarded again with different bytes (a re-send) is the same message: no new section either.
    const resent = await post(msg({ id, text: 'A different body for the same id.' }).raw, { token: mailToken });
    expect([resent.status, resent.json.duplicate, resent.json.itemId]).toEqual([200, true, itemId]);
    expect(tables.map((t) => count(`SELECT COUNT(*) AS n FROM ${t}`)).slice(0, 3)).toEqual(before.slice(0, 3));
    expect(markdownOf(itemId)).toBe(markdown);
  });

  it('a reply joins the thread as a new section of the same note (201, duplicate false)', async () => {
    await setAllowlist(['alice@example.test', 'bob@example.test']);
    const root = msg({ id: `root${counter += 1}@mail.example.test`, subject: 'Thread subject', text: 'Opening message.' });
    const a = await post(root.raw, { token: mailToken });
    const reply = msg({ subject: 'Re: Thread subject', text: 'A reply in the thread.', from: 'Bob <bob@example.test>', inReplyTo: `<${root.id}>`, refs: `<${root.id}>` });
    const b = await post(reply.raw, { token: mailToken });
    expect([a.status, b.status, b.json.duplicate]).toEqual([201, 201, false]);
    expect(b.json.itemId).toBe(a.json.itemId);
    expect(markdownOf(a.json.itemId)).toContain('Opening message.');
    expect(markdownOf(a.json.itemId)).toContain('A reply in the thread.');
  });

  it('applies the sender allowlist to the From address: exact entries, @domain entries (never subdomains), case-insensitive, and nothing else', async () => {
    await setAllowlist(['alice@example.test', '@corp.test']);
    const cases: Array<[string, string]> = [
      ['alice@example.test', 'accepted'], ['ALICE@Example.TEST', 'accepted'], ['carol@corp.test', 'accepted'], ['bob@example.test', 'sender-not-allowed'],
      ['dave@mail.corp.test', 'sender-not-allowed'], ['erin@evilcorp.test', 'sender-not-allowed'], ['alice@example.test.evil.test', 'sender-not-allowed'],
    ];
    for (const [from, expected] of cases) {
      const res = await post(msg({ from }).raw, { token: mailToken });
      expect(res.status, `${from} ${res.body}`).toBeLessThan(300);
      expect([from, res.json.reason ?? res.json.result]).toEqual([from, expected]);
    }
  });

  it('fails closed with an empty allowlist: every message is dropped (200, sender-not-allowed) and the parser is never started', async () => {
    await setAllowlist([]);
    const before = parseCalls;
    const items = count('SELECT COUNT(*) AS n FROM items');
    const res = await post(msg().raw, { token: mailToken });
    expect([res.status, res.json]).toEqual([200, { result: 'dropped', reason: 'sender-not-allowed', duplicate: false, itemId: null }]);
    expect(parseCalls).toBe(before);
    expect(count('SELECT COUNT(*) AS n FROM items')).toBe(items);
    await setAllowlist(['alice@example.test']);
  });

  it('answers every drop reason with a 200 and a closed reason, stores nothing and counts each one', async () => {
    await setAllowlist(['alice@example.test']);
    const items = count('SELECT COUNT(*) AS n FROM items');
    const mail = count('SELECT COUNT(*) AS n FROM mail_messages');
    const before = (await settings()).dropped as Record<string, number>;
    const cases: Array<[string, Uint8Array, PostOptions]> = [
      ['unauthenticated', msg().raw, { cfAuth: 'dmarc=fail' }],
      ['unauthenticated', msg().raw, { cfAuth: 'unavailable' }],
      ['unauthenticated', msg().raw, { cfAuth: 'dmarc=none' }],
      ['sender-not-allowed', msg({ from: 'mallory@example.test' }).raw, {}],
      ['unparseable', msg({ text: 'MARK:unparseable' }).raw, {}],
      ['too-large', msg({ text: 'MARK:toolarge' }).raw, {}],
      ['no-sender', msg({ from: '' }).raw, {}],
    ];
    for (const [reason, raw, options] of cases) {
      const res = await post(raw, { token: mailToken, ...options });
      expect([reason, res.status, res.json], res.body).toEqual([reason, 200, { result: 'dropped', reason, duplicate: false, itemId: null }]);
      expect(Value.Check(MailIngestResponse, res.json)).toBe(true);
    }
    expect(count('SELECT COUNT(*) AS n FROM items')).toBe(items);
    expect(count('SELECT COUNT(*) AS n FROM mail_messages')).toBe(mail);
    const after = (await settings()).dropped as Record<string, number>;
    expect(after.unauthenticated! - before.unauthenticated!).toBe(3);
    for (const reason of ['sender-not-allowed', 'unparseable', 'too-large', 'no-sender']) expect(after[reason]! - before[reason]!, reason).toBe(1);
    for (const reason of MAIL_DROP_REASONS) expect(typeof after[reason]).toBe('number');
  });

  it("trusts only the Worker's dmarc=pass verdict: an Authentication-Results header inside the message counts for nothing", async () => {
    await setAllowlist(['alice@example.test']);
    // A message that CLAIMS a passing result in its own headers is still unauthenticated when the Worker says nothing.
    const forged = new TextEncoder().encode(`Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=example.test\r\n${Buffer.from(msg().raw).toString('utf8')}`);
    const res = await post(forged, { token: mailToken, cfAuth: 'dmarc=none' });
    expect(res.json).toMatchObject({ result: 'dropped', reason: 'unauthenticated' });
  });

  it("authenticates by the Hub's own DKIM when it aligns with the From domain (whatever the Worker said), and not when it does not", async () => {
    await setAllowlist(['alice@example.test']);
    try {
      dkimVerdict = { status: 'pass', domains: ['example.test'] };
      const aligned = await post(msg().raw, { token: mailToken, cfAuth: 'unavailable' });
      expect([aligned.status, aligned.json.result]).toEqual([201, 'accepted']);
      expect(hubAudit('savesphere.mail-received').at(-1)!.detail_json).toContain('"by":"dkim"');
      dkimVerdict = { status: 'pass', domains: ['attacker.test'] };
      const other = await post(msg().raw, { token: mailToken, cfAuth: 'dmarc=none' });
      expect(other.json).toMatchObject({ result: 'dropped', reason: 'unauthenticated' });
      dkimVerdict = { status: 'policy' };
      expect((await post(msg().raw, { token: mailToken, cfAuth: 'unavailable' })).json.reason).toBe('unauthenticated');
    } finally {
      dkimVerdict = { status: 'not-verified' };
    }
  });
});

describe('POST /api/v1/ingest/mail: transient failures and the rate bucket', () => {
  it('answers a failure of the Hub itself with a 5xx and Retry-After (so the Worker retries), counts nothing as dropped, and the retry then succeeds', async () => {
    await setAllowlist(['alice@example.test']);
    const { raw } = msg();
    const before = await settings();
    parseMode = 'crash';
    try {
      const res = await post(raw, { token: mailToken });
      expect([res.status, res.headers['retry-after']]).toEqual([503, '30']);
    } finally {
      parseMode = 'normal';
    }
    expect((await settings()).dropped).toEqual(before.dropped);
    const retry = await post(raw, { token: mailToken });
    expect([retry.status, retry.json.result]).toEqual([201, 'accepted']);
  });

  it('is metered in its own bucket with Retry-After, separate from the capture bucket', async () => {
    const limited = await startUploadHub({ saveSphere: true, mail: { parse: fakeParse }, rateLimit: { flood: GENEROUS, read: GENEROUS, ingestToken: GENEROUS, ingestFailure: GENEROUS, ingestMail: { perMinute: 60, burst: 4 } } });
    try {
      const minted = await limited.call('POST', '/admin/ingest-tokens', { cookie: limited.owner.cookie, csrf: limited.owner.csrf, body: { label: 'm', scopes: ['ingest:mail'] } });
      const token = minted.json.secret as string;
      const send = (): Promise<{ statusCode: number; headers: Record<string, unknown> }> => limited.hub.app.inject({
        method: 'POST', url: '/api/v1/ingest/mail', payload: Buffer.from(msg().raw),
        headers: { host: `127.0.0.1:${limited.hub.port}`, authorization: `Bearer ${token}`, 'content-type': 'message/rfc822', 'x-dude-cf-auth': 'dmarc=pass', 'x-dude-raw-size': String(msg().raw.byteLength) },
      }) as never;
      // 4 requests pass the bucket (the empty allowlist then drops them: 200 or 400 for the size header, never 429); the 5th is metered.
      for (let i = 0; i < 4; i += 1) expect((await send()).statusCode).not.toBe(429);
      const limitedResponse = await send();
      expect(limitedResponse.statusCode).toBe(429);
      expect(Number(limitedResponse.headers['retry-after'])).toBeGreaterThan(0);
    } finally {
      await limited.close();
    }
  });
});

describe('what the mail route records', () => {
  it('counts every message the route handled, in the owner-visible settings, and nothing in it names a sender, a subject or a body', async () => {
    const res = await owner('GET', '/savesphere/settings/mail');
    expect(res.status).toBe(200);
    expect(Value.Check(MailSettingsResponse, res.json)).toBe(true);
    expect(res.json.accepted).toBeGreaterThan(0);
    expect(res.json.unparseable).toBe(res.json.dropped.unparseable);
    expect(res.json.unparseable).toBeGreaterThan(0);
    expect(res.json.lastReceivedAt).not.toBeNull();
    expect(res.json.allowlistSize).toBe(1);
    expect(JSON.stringify(res.json)).not.toMatch(/example\.test|alice/i);
  });

  it('keeps every address, subject, body and the token out of the log, the audit log and the outbox, and every event it writes is in the closed list', async () => {
    const received = hubAudit('savesphere.mail-received');
    const dropped = hubAudit('savesphere.mail-dropped');
    expect(received.length).toBeGreaterThan(0);
    expect(dropped.length).toBeGreaterThan(0);
    for (const row of received) expect([row.actor_kind, row.actor_id, row.outcome]).toEqual(['system', mailTokenId, 'success']);
    for (const row of dropped) expect([row.actor_kind, row.outcome]).toEqual(['system', 'denied']);
    for (const row of dropped) expect(Object.keys(JSON.parse(row.detail_json) as object).sort()).toEqual(['bytes', 'cfAuth', 'outboxRef', 'reason']);
    for (const row of received) expect(Object.keys(JSON.parse(row.detail_json) as object).sort()).toEqual(['by', 'bytes', 'duplicate', 'itemId', 'outboxRef', 'skipped', 'thread']);
    const events = hub.hub.hub.db.prepare("SELECT DISTINCT event FROM audit_events WHERE event LIKE 'savesphere.mail-%'").all() as Array<{ event: string }>;
    for (const { event } of events) expect(HUB_AUDIT_EVENTS as readonly string[]).toContain(event);

    const outbox = JSON.stringify(hub.sdb.db.prepare('SELECT * FROM audit_outbox').all());
    const audit = JSON.stringify(hub.hub.hub.db.prepare('SELECT * FROM audit_events').all());
    const log = logLines.join('');
    expect(log.length).toBeGreaterThan(0);
    for (const secret of ['alice@', 'bob@', 'mallory@', 'carol@', 'example.test', 'Plan for the week', 'Thread subject', 'Replay me exactly once', 'A reply in the thread', mailToken]) {
      expect(log, `log: ${secret}`).not.toContain(secret);
      expect(audit, `audit: ${secret}`).not.toContain(secret);
      expect(outbox, `outbox: ${secret}`).not.toContain(secret);
    }
  });
});

describe('the owner allowlist routes', () => {
  let session: { cookie: string; csrf: string } | undefined;
  const as = (method: string, p: string, body?: unknown): Promise<ApiResult> => {
    const who = session ?? hub.owner;
    return hub.call(method, p, { cookie: who.cookie, csrf: who.csrf, ...(body === undefined ? {} : { body }) });
  };

  it('are owner-only: no credential, an ingest token (any scope) and a device token cannot read or replace the list', async () => {
    const device = await deviceBearerFor(hub);
    for (const [method, p, body] of [['GET', '/savesphere/settings/mail-allowlist'], ['PUT', '/savesphere/settings/mail-allowlist', { entries: [] }], ['GET', '/savesphere/settings/mail']] as const) {
      expect((await hub.call(method, p, { noOrigin: true, ...(body === undefined ? {} : { body }) })).status, `${method} ${p}`).toBe(401);
      expect((await bearer(mailToken, method, p, body)).status, `${method} ${p} with an ingest token`).toBe(401);
      expect((await bearer(device, method, p, body)).status, `${method} ${p} with a device token`).toBe(403);
    }
  });

  it('reads the list sorted and normalised, replaces it (normalising case and spaces, dropping duplicates) and audits counts only', async () => {
    await setAllowlist([]);
    const empty = await as('GET', '/savesphere/settings/mail-allowlist');
    expect(Value.Check(MailAllowlistResponse, empty.json)).toBe(true);
    expect(empty.json.entries).toEqual([]);
    const put = await as('PUT', '/savesphere/settings/mail-allowlist', { entries: [' Zed@Example.test ', '@Corp.TEST', 'alice@example.test', 'ALICE@example.test'] });
    expect(put.status, put.raw.body).toBe(200);
    expect(put.json.entries).toEqual(['@corp.test', 'alice@example.test', 'zed@example.test']);
    expect((await as('GET', '/savesphere/settings/mail-allowlist')).json.entries).toEqual(put.json.entries);
    expect((await as('GET', '/savesphere/settings/mail')).json.allowlistSize).toBe(3);
    const rows = hubAudit('savesphere.mail-settings-updated');
    const last = JSON.parse(rows.at(-1)!.detail_json) as Record<string, unknown>;
    expect(last).toMatchObject({ setting: 'mail-allowlist', count: 3, added: 3, removed: 0 });
    expect(rows.at(-1)!.actor_kind).toBe('owner');
    for (const row of rows) expect(row.detail_json).not.toMatch(/example|corp|alice|zed/i);
    // A PUT replaces: the next list drops two entries and adds one.
    const next = await as('PUT', '/savesphere/settings/mail-allowlist', { entries: ['alice@example.test', 'new@example.test'] });
    expect(next.json.entries).toEqual(['alice@example.test', 'new@example.test']);
    expect(JSON.parse(hubAudit('savesphere.mail-settings-updated').at(-1)!.detail_json)).toMatchObject({ count: 2, added: 1, removed: 2 });
    await setAllowlist(['alice@example.test']);
  });

  it('refuses an invalid entry or more than 200 entries with a 400 and changes nothing', async () => {
    await setAllowlist(['alice@example.test']);
    for (const entries of [['*@example.test'], ['example.test'], ['@com'], ['Alice <alice@example.test>'], ['a@b@example.test'], ['alice@example.test', 'nope'], [''], ['a'.repeat(300) + '@example.test']]) {
      const res = await as('PUT', '/savesphere/settings/mail-allowlist', { entries });
      expect(res.status, JSON.stringify(entries).slice(0, 60)).toBe(400);
    }
    const tooMany = Array.from({ length: 201 }, (_, i) => `u${i}@example.test`);
    expect((await as('PUT', '/savesphere/settings/mail-allowlist', { entries: tooMany })).status).toBe(400);
    expect((await as('PUT', '/savesphere/settings/mail-allowlist', { entries: [], extra: true })).status).toBe(400);
    const exactly = Array.from({ length: 200 }, (_, i) => `u${i}@example.test`);
    expect((await as('PUT', '/savesphere/settings/mail-allowlist', { entries: exactly })).json.entries).toHaveLength(200);
    await setAllowlist(['alice@example.test']);
    expect((await as('GET', '/savesphere/settings/mail-allowlist')).json.entries).toEqual(['alice@example.test']);
  });

  it('needs a recent step-up for the PUT (a lapsed session is refused and nothing changes); reading never does', async () => {
    hub.clock.t += STEP_UP_WINDOW_MS + 1;
    const lapsed = await as('PUT', '/savesphere/settings/mail-allowlist', { entries: ['other@example.test'] });
    expect([lapsed.status, lapsed.json.error.code]).toEqual([403, 'step-up-required']);
    expect((await as('GET', '/savesphere/settings/mail-allowlist')).json.entries).toEqual(['alice@example.test']);
    expect((await as('GET', '/savesphere/settings/mail')).status).toBe(200);
    const stepped = await hub.call('POST', '/auth/step-up', { cookie: hub.owner.cookie, csrf: hub.owner.csrf, body: { password: PASSWORD } });
    expect(stepped.status, stepped.raw.body).toBe(200);
    session = { cookie: cookieValueOf(stepped.setCookie), csrf: stepped.json.csrfToken as string };
    expect((await as('PUT', '/savesphere/settings/mail-allowlist', { entries: ['other@example.test'] })).status).toBe(200);
    expect((await as('GET', '/savesphere/settings/mail-allowlist')).json.entries).toEqual(['other@example.test']);
  });
});

describe('a Hub with SaveSphere storage but no mail pipeline', () => {
  it('answers the owner routes 409 unavailable and the Worker route 503 (so the sender retries), never a drop', async () => {
    const bare = await startUploadHub({ saveSphere: true });
    try {
      const minted = await bare.call('POST', '/admin/ingest-tokens', { cookie: bare.owner.cookie, csrf: bare.owner.csrf, body: { label: 'm', scopes: ['ingest:mail'] } });
      const raw = msg().raw;
      const res = await bare.hub.app.inject({
        method: 'POST', url: '/api/v1/ingest/mail', payload: Buffer.from(raw),
        headers: { host: `127.0.0.1:${bare.hub.port}`, authorization: `Bearer ${minted.json.secret}`, 'content-type': 'message/rfc822', 'x-dude-cf-auth': 'dmarc=pass', 'x-dude-raw-size': String(raw.byteLength) },
      });
      expect([res.statusCode, res.headers['retry-after']]).toEqual([503, '30']);
      const owner409 = await bare.call('GET', '/savesphere/settings/mail', { cookie: bare.owner.cookie, csrf: bare.owner.csrf });
      expect([owner409.status, owner409.json.error.reason]).toEqual([409, 'unavailable']);
    } finally {
      await bare.close();
    }
  });
});

describe('the real worker-pool parser behind the route', () => {
  let bundle: string;
  let pool: WorkerPool;
  let real: UploadHub;
  const scratch = mkdtempSync(path.join(os.tmpdir(), 'ss-mailroute-'));
  beforeAll(async () => {
    bundle = await buildTestExtractionBundle();
    pool = createWorkerPool({ scratchRoot: path.join(scratch, 'workers'), command: testExtractionCommand(bundle), crashBackoff: { baseMs: 1, maxMs: 5 }, size: 2 });
    await pool.start();
    real = await startUploadHub({ saveSphere: true, mail: { parse: createMailParser({ workers: pool, workDir: path.join(scratch, 'work') }) }, rateLimit: { flood: GENEROUS, ingestMail: GENEROUS } });
  }, 120_000);
  afterAll(async () => { await real.close(); await pool.shutdown(); rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

  it('parses a multipart message with an attachment, drops a nesting bomb as unparseable, and a plain note carries the converted body', async () => {
    const minted = await real.call('POST', '/admin/ingest-tokens', { cookie: real.owner.cookie, csrf: real.owner.csrf, body: { label: 'm', scopes: ['ingest:mail'] } });
    const token = minted.json.secret as string;
    const put = await real.call('PUT', '/savesphere/settings/mail-allowlist', { cookie: real.owner.cookie, csrf: real.owner.csrf, body: { entries: ['@example.test'] } });
    expect(put.status, put.raw.body).toBe(200);
    const send = async (raw: Uint8Array): Promise<{ statusCode: number; json: any }> => {
      const res = await real.hub.app.inject({
        method: 'POST', url: '/api/v1/ingest/mail', payload: Buffer.from(raw),
        headers: { host: `127.0.0.1:${real.hub.port}`, authorization: `Bearer ${token}`, 'content-type': 'message/rfc822', 'x-dude-cf-auth': 'dmarc=pass', 'x-dude-raw-size': String(raw.byteLength), 'x-dude-envelope-to': 'save@dude.example.test' },
      });
      return { statusCode: res.statusCode, json: JSON.parse(res.body) as unknown };
    };
    const ok = await send(multipartMessage({
      text: 'plain version', html: '<p>The <b>real</b> parser read this.</p>', files: [{ name: 'photo.png', type: 'image/png', bytes: PNG_BYTES }],
      fields: { messageId: '<real-1@example.test>', subject: 'Real worker', from: 'Alice Example <alice@example.test>' },
    }));
    expect([ok.statusCode, ok.json.result]).toEqual([201, 'accepted']);
    const markdown = noteStateToMarkdown(real.ss!.docs.getState(ok.json.itemId as string).state);
    expect(markdown).toContain('real');
    expect(markdown).toContain('parser read this');
    expect((real.sdb.db.prepare('SELECT COUNT(*) AS n FROM attachments WHERE item_id = ?').get(ok.json.itemId) as { n: number }).n).toBe(2);
    const replay = await send(multipartMessage({
      text: 'plain version', html: '<p>The <b>real</b> parser read this.</p>', files: [{ name: 'photo.png', type: 'image/png', bytes: PNG_BYTES }],
      fields: { messageId: '<real-1@example.test>', subject: 'Real worker', from: 'Alice Example <alice@example.test>' },
    }));
    expect([replay.statusCode, replay.json.duplicate]).toEqual([200, true]);
    const { nestedBomb } = await import('../savesphere/mail/mail-fixtures.js');
    const bomb = await send(nestedBomb(300));
    expect([bomb.statusCode, bomb.json]).toEqual([200, { result: 'dropped', reason: 'unparseable', duplicate: false, itemId: null }]);
    expect((await real.call('GET', '/savesphere/settings/mail', { cookie: real.owner.cookie, csrf: real.owner.csrf })).json).toMatchObject({ accepted: 1, duplicates: 1, unparseable: 1 });
  });
});
