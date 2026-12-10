import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Value } from 'typebox/value';
import { HUB_AUDIT_EVENTS, MAIL_WORKER_SCRIPT_NAME, MAIL_WORKER_STEPS, MAIL_WORKER_TOKEN_LABEL, MailWorkerDeployResponse } from '@dude-devtools/contracts/hub';
import { CloudflareError } from '../savesphere/mail/cloudflare-client.js';
import type { CloudflareClient, CloudflareClientFactory, WorkerUpload } from '../savesphere/mail/cloudflare-client.js';
import { EMAIL_WORKER_SOURCE } from '../savesphere/mail/email-worker-source.generated.js';
import { STEP_UP_WINDOW_MS } from '../auth/sessions.js';
import { PASSWORD, cookieValueOf, startAuthHub } from './auth-test-helpers.js';
import type { ApiResult } from './auth-test-helpers.js';
import { hubLoggerOptions } from './logger.js';
import { deviceBearerFor, startUploadHub } from './uploads-test-helpers.js';
import type { UploadHub } from './uploads-test-helpers.js';

/**
 * `POST /api/v1/savesphere/mail/worker/deploy` (32-SS3, Milestone 906, PD-192) against the real Hub with a FAKE Cloudflare client (no network): who may call it, the step order, that Email Routing
 * off stops before anything is uploaded or minted, that a re-run updates the rule and rotates the Worker's token, that a failed run leaves the old Worker working, and that the API token and the
 * minted secret reach nothing but the fake Cloudflare (no log line, audit row, outbox row or response).
 */
const API_TOKEN = 'cfapitoken_MARKER0123456789abcdef';
const DOMAIN = 'example.net';
const BODY = { apiToken: API_TOKEN, domain: DOMAIN, hubUrl: 'https://hub.example.net' };
const PATH = '/savesphere/mail/worker/deploy';

interface Rule { id: string; address: string; script: string }
/** A stateful stand-in for the Cloudflare account: one zone, a rule list, the uploaded scripts, and a call log. */
class FakeCloudflare implements CloudflareClient {
  readonly calls: string[] = [];
  readonly uploads: WorkerUpload[] = [];
  readonly secrets: string[] = [];
  readonly rules: Rule[] = [];
  routingEnabled = true;
  zoneKnown = true;
  /** A call name (`findZone`, `uploadWorker`, ...) that throws this error. */
  failing = new Map<string, CloudflareError>();
  private n = 0;
  private step(name: string): void { this.calls.push(name); const error = this.failing.get(name); if (error !== undefined) throw error; }
  findZone(domain: string) { this.step('findZone'); return Promise.resolve(this.zoneKnown && domain === DOMAIN ? { zoneId: 'zoneid-1', accountId: 'acctid-1' } : null); }
  emailRoutingEnabled() { this.step('emailRoutingEnabled'); return Promise.resolve(this.routingEnabled); }
  uploadWorker(_account: string, upload: WorkerUpload) { this.step('uploadWorker'); this.uploads.push(upload); return Promise.resolve(); }
  putWorkerSecret(_account: string, script: string, name: string, value: string) { this.step('putWorkerSecret'); expect([script, name]).toEqual([MAIL_WORKER_SCRIPT_NAME, 'INGEST_TOKEN']); this.secrets.push(value); return Promise.resolve(); }
  findRule(_zone: string, address: string) { this.step('findRule'); const rule = this.rules.find((r) => r.address === address); return Promise.resolve(rule === undefined ? null : { id: rule.id }); }
  createRule(_zone: string, address: string, script: string) { this.step('createRule'); this.rules.push({ id: `rule-${(this.n += 1)}`, address, script }); return Promise.resolve(); }
  updateRule(_zone: string, id: string, address: string, script: string) { this.step('updateRule'); const rule = this.rules.find((r) => r.id === id)!; rule.address = address; rule.script = script; return Promise.resolve(); }
}

const logLines: string[] = [];
const cloudflare = new FakeCloudflare();
const tokensGiven: string[] = [];
const factory: CloudflareClientFactory = (apiToken) => { tokensGiven.push(apiToken); return cloudflare; };
let hub: UploadHub;
let session: { cookie: string; csrf: string };

beforeAll(async () => {
  hub = await startUploadHub({
    mailWorker: { cloudflare: factory },
    rateLimit: { flood: { perMinute: 6_000_000, burst: 1_000_000 } },
    logger: hubLoggerOptions({ write: (chunk: string) => { logLines.push(chunk); } }, { DUDE_HUB_LOG_LEVEL: 'trace' }),
  });
  session = hub.owner;
});
afterAll(async () => { await hub.close(); });

const deploy = (body: unknown = BODY, who: { cookie: string; csrf: string } = session): Promise<ApiResult> => hub.call('POST', PATH, { cookie: who.cookie, csrf: who.csrf, body });
const hubAudit = (): Array<{ event: string; actor_kind: string; actor_id: string | null; outcome: string; detail_json: string | null }> =>
  hub.hub.hub.db.prepare("SELECT event, actor_kind, actor_id, outcome, detail_json FROM audit_events WHERE event = 'savesphere.mail-worker-deployed' ORDER BY seq").all() as never;
const workerTokens = (): Array<{ id: string; scopes_json: string; revoked_at: number | null; token_hash: string }> =>
  hub.sdb.db.prepare('SELECT id, scopes_json, revoked_at, token_hash FROM ingest_tokens WHERE label = ? ORDER BY created_at, id').all(MAIL_WORKER_TOKEN_LABEL) as never;
const live = (): ReturnType<typeof workerTokens> => workerTokens().filter((t) => t.revoked_at === null);
const sha = (secret: string): string => createHash('sha256').update(secret).digest('hex');
const reset = (): void => {
  cloudflare.calls.length = 0; cloudflare.uploads.length = 0; cloudflare.secrets.length = 0; cloudflare.rules.length = 0;
  cloudflare.routingEnabled = true; cloudflare.zoneKnown = true; cloudflare.failing.clear();
};
const outcomes = (res: ApiResult): string[] => (res.json.steps as Array<{ step: string; outcome: string }>).map((s) => `${s.step}:${s.outcome}`);

describe('who may deploy', () => {
  it('is owner only: no credential, a device token and an ingest token are refused and Cloudflare is never called', async () => {
    reset();
    const device = await deviceBearerFor(hub);
    const mailToken = (await hub.call('POST', '/admin/ingest-tokens', { cookie: hub.owner.cookie, csrf: hub.owner.csrf, body: { label: 'other', scopes: ['ingest:mail'] } })).json.secret as string;
    expect((await hub.call('POST', PATH, { body: BODY })).status).toBe(401);
    expect([401, 403]).toContain((await hub.call('POST', PATH, { bearer: device, noOrigin: true, body: BODY })).status);
    expect([401, 403]).toContain((await hub.call('POST', PATH, { bearer: mailToken, noOrigin: true, body: BODY })).status);
    expect(cloudflare.calls).toEqual([]);
    expect(tokensGiven).toEqual([]);
    expect(live()).toHaveLength(0);
  });

  it('needs a recent step-up: a lapsed session is refused with step-up-required and nothing is called', async () => {
    reset();
    hub.clock.t += STEP_UP_WINDOW_MS + 1;
    const lapsed = await deploy();
    expect([lapsed.status, lapsed.json.error.code]).toEqual([403, 'step-up-required']);
    expect(cloudflare.calls).toEqual([]);
    const stepped = await hub.call('POST', '/auth/step-up', { cookie: hub.owner.cookie, csrf: hub.owner.csrf, body: { password: PASSWORD } });
    expect(stepped.status, stepped.raw.body).toBe(200);
    session = { cookie: cookieValueOf(stepped.setCookie), csrf: stepped.json.csrfToken as string };
  });

  it('answers 409 unavailable on a Hub with no SaveSphere storage', async () => {
    const bare = await startAuthHub({});
    try {
      const owner = await bare.signIn();
      const res = await bare.call('POST', PATH, { cookie: owner.cookie, csrf: owner.csrf, body: BODY });
      expect([res.status, res.json.error.reason]).toEqual([409, 'unavailable']);
    } finally { await bare.close(); }
  });
});

describe('the deploy', () => {
  it('runs the steps in order, uploads the embedded Worker with its bindings, sets the secret from a token it minted, and creates the rule', async () => {
    reset();
    const res = await deploy();
    expect(res.status, res.raw.body).toBe(200);
    expect(Value.Check(MailWorkerDeployResponse, res.json)).toBe(true);
    expect(res.json).toEqual({ result: 'deployed', steps: MAIL_WORKER_STEPS.map((step) => ({ step, outcome: step === 'rule' ? 'created' : 'ok' })), rotated: false });
    expect(res.raw.headers['cache-control']).toBe('no-store');
    expect(cloudflare.calls).toEqual(['findZone', 'emailRoutingEnabled', 'uploadWorker', 'putWorkerSecret', 'findRule', 'createRule']);
    expect(tokensGiven.at(-1)).toBe(API_TOKEN);
    expect(cloudflare.uploads[0]).toEqual({ scriptName: MAIL_WORKER_SCRIPT_NAME, moduleSource: EMAIL_WORKER_SOURCE, bindings: [{ name: 'HUB_URL', text: 'https://hub.example.net' }] });
    expect(cloudflare.rules).toEqual([{ id: 'rule-1', address: 'save@example.net', script: MAIL_WORKER_SCRIPT_NAME }]);
    // The Worker's secret is an ingest:mail token the Hub minted: hashed in the store, scoped to mail only, never returned.
    const [minted, ...rest] = live();
    expect(rest).toEqual([]);
    expect(JSON.parse(minted!.scopes_json)).toEqual(['ingest:mail']);
    expect(cloudflare.secrets).toHaveLength(1);
    expect(sha(cloudflare.secrets[0]!)).toBe(minted!.token_hash);
    expect(cloudflare.secrets[0]).toMatch(/^dit_/);
    expect(res.raw.body).not.toContain(cloudflare.secrets[0]);
    expect(res.raw.body).not.toContain(API_TOKEN);
    expect(res.raw.body).not.toMatch(/zoneid|acctid|example\.net|save@/);
  });

  it('a re-run UPDATES the rule (never a second one), rotates the Worker token and keeps exactly one live', async () => {
    const before = live();
    expect(before).toHaveLength(1);
    cloudflare.calls.length = 0; cloudflare.secrets.length = 0; cloudflare.uploads.length = 0;
    const res = await deploy();
    expect(res.status, res.raw.body).toBe(200);
    expect(res.json).toEqual({ result: 'deployed', steps: MAIL_WORKER_STEPS.map((step) => ({ step, outcome: step === 'rule' ? 'updated' : 'ok' })), rotated: true });
    expect(cloudflare.calls).toEqual(['findZone', 'emailRoutingEnabled', 'uploadWorker', 'putWorkerSecret', 'findRule', 'updateRule']);
    expect(cloudflare.rules).toHaveLength(1);
    const after = live();
    expect(after).toHaveLength(1);
    expect(after[0]!.id).not.toBe(before[0]!.id);
    expect(workerTokens().find((t) => t.id === before[0]!.id)!.revoked_at).not.toBeNull();
    expect(sha(cloudflare.secrets[0]!)).toBe(after[0]!.token_hash);
  });

  it('sets ON_FAILURE=forward and FORWARD_TO only when a fallback address is given, and a re-run without it drops them', async () => {
    reset();
    expect((await deploy({ ...BODY, forwardTo: 'Me@Example.org' })).status).toBe(200);
    expect(cloudflare.uploads[0]!.bindings).toEqual([{ name: 'HUB_URL', text: 'https://hub.example.net' }, { name: 'ON_FAILURE', text: 'forward' }, { name: 'FORWARD_TO', text: 'me@example.org' }]);
    expect((await deploy({ ...BODY, hubUrl: 'https://hub.example.net/' })).status).toBe(200);
    expect(cloudflare.uploads[1]!.bindings).toEqual([{ name: 'HUB_URL', text: 'https://hub.example.net' }]);
  });
});

describe('what stops the deploy', () => {
  it('Email Routing off: a closed result, nothing uploaded, no token minted, no rule touched (the deploy never enables it)', async () => {
    reset();
    const liveBefore = live().map((t) => t.id);
    cloudflare.routingEnabled = false;
    const res = await deploy();
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ result: 'email-routing-off', steps: [{ step: 'zone', outcome: 'ok' }, { step: 'email-routing', outcome: 'failed' }, { step: 'worker', outcome: 'skipped' }, { step: 'secret', outcome: 'skipped' }, { step: 'rule', outcome: 'skipped' }], rotated: false });
    expect(cloudflare.calls).toEqual(['findZone', 'emailRoutingEnabled']);
    expect(live().map((t) => t.id)).toEqual(liveBefore);
  });

  it('an unknown zone is zone-not-found and stops at the first step', async () => {
    reset();
    cloudflare.zoneKnown = false;
    const res = await deploy();
    expect([res.json.result, outcomes(res)[0], cloudflare.calls]).toEqual(['zone-not-found', 'zone:failed', ['findZone']]);
  });

  it('maps Cloudflare refusals to closed results at the step that failed', async () => {
    const cases: Array<[string, CloudflareError['kind'], number | null, string, string]> = [
      ['findZone', 'unauthorized', 401, 'token-rejected', 'zone'], ['emailRoutingEnabled', 'forbidden', 403, 'permission-denied', 'email-routing'],
      ['uploadWorker', 'rate-limited', 429, 'cloudflare-rate-limited', 'worker'], ['putWorkerSecret', 'unavailable', null, 'cloudflare-unavailable', 'secret'],
      ['findRule', 'forbidden', 403, 'permission-denied', 'rule'], ['createRule', 'refused', 400, 'cloudflare-refused', 'rule'],
    ];
    for (const [call, kind, status, result, step] of cases) {
      reset();
      cloudflare.failing.set(call, new CloudflareError(kind, status));
      const res = await deploy();
      expect([call, res.status, res.json.result], res.raw.body).toEqual([call, 200, result]);
      expect(outcomes(res).find((o) => o.startsWith(`${step}:`)), call).toBe(`${step}:failed`);
      expect(res.raw.body).not.toContain(API_TOKEN);
    }
  });

  it('a run that fails before the secret is set leaves the old Worker token live and revokes the one it minted', async () => {
    reset();
    expect((await deploy()).status).toBe(200);
    const working = live();
    expect(working).toHaveLength(1);
    const all = workerTokens().length;
    cloudflare.failing.set('uploadWorker', new CloudflareError('forbidden', 403));
    expect((await deploy()).json.result).toBe('permission-denied');
    cloudflare.failing.clear();
    cloudflare.failing.set('putWorkerSecret', new CloudflareError('unavailable', null));
    expect((await deploy()).json.result).toBe('cloudflare-unavailable');
    expect(live().map((t) => t.id)).toEqual(working.map((t) => t.id));
    expect(workerTokens().length).toBe(all + 2);
    expect(workerTokens().filter((t) => t.revoked_at !== null).length).toBeGreaterThanOrEqual(2);
  });

  it('a run that fails AFTER the secret is set keeps the new token (the Worker holds it) and revokes the old one', async () => {
    reset();
    expect((await deploy()).status).toBe(200);
    const old = live();
    expect(old).toHaveLength(1);
    cloudflare.failing.set('updateRule', new CloudflareError('unavailable', 502));
    const res = await deploy();
    expect([res.json.result, res.json.rotated]).toEqual(['cloudflare-unavailable', true]);
    expect(outcomes(res)).toEqual(['zone:ok', 'email-routing:ok', 'worker:ok', 'secret:ok', 'rule:failed']);
    const now = live();
    expect(now).toHaveLength(1);
    expect(now[0]!.id).not.toBe(old[0]!.id);
    expect(sha(cloudflare.secrets.at(-1)!)).toBe(now[0]!.token_hash);
  });
});

describe('what the Hub refuses before calling Cloudflare', () => {
  it('a Hub URL a Worker cannot reach, or a bad fallback address, is a 400 that repeats nothing', async () => {
    reset();
    const calledBefore = tokensGiven.length;
    for (const hubUrl of ['http://hub.example.net', 'https://localhost', 'https://hub.local', 'https://127.0.0.1', 'https://10.0.0.5', 'https://192.168.1.2:8443', 'https://[::1]', 'https://hub.example.net/path', 'https://hub.example.net/?x=1', 'https://user:pw@hub.example.net', 'https://intranet', 'ftp://hub.example.net']) {
      const res = await deploy({ ...BODY, hubUrl });
      expect([hubUrl, res.status], res.raw.body).toEqual([hubUrl, 400]);
      expect(res.raw.body).not.toContain('pw@');
    }
    for (const forwardTo of ['not an address', '*@example.org', 'a@b', 'Me <me@example.org>']) expect([forwardTo, (await deploy({ ...BODY, forwardTo })).status]).toEqual([forwardTo, 400]);
    expect(tokensGiven.length).toBe(calledBefore);
    expect(cloudflare.calls).toEqual([]);
  });

  it('refuses a malformed body without echoing the API token', async () => {
    reset();
    const marker = 'MARKER-with-bad-chars-!!!-not-a-token';
    const bad: unknown[] = [
      { ...BODY, apiToken: marker }, { ...BODY, apiToken: 'short' }, { ...BODY, domain: 'Example.NET' }, { ...BODY, domain: 'nodots' }, { ...BODY, domain: 'a b.example' },
      { domain: DOMAIN, hubUrl: BODY.hubUrl }, { ...BODY, extra: 1 }, { ...BODY, apiToken: 1 },
    ];
    for (const body of bad) {
      const res = await deploy(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.raw.body).not.toContain(marker);
      expect(res.raw.body).not.toContain(API_TOKEN);
    }
    expect(cloudflare.calls).toEqual([]);
  });
});

describe('what is recorded', () => {
  it('audits every run with closed words only, as the owner, and the API token and secrets reach no log, audit row, outbox row or response', async () => {
    const rows = hubAudit();
    expect(rows.length).toBeGreaterThanOrEqual(8);
    expect(HUB_AUDIT_EVENTS).toContain('savesphere.mail-worker-deployed');
    for (const row of rows) {
      expect(row.actor_kind).toBe('owner');
      expect(['success', 'failure']).toContain(row.outcome);
      const detail = JSON.parse(row.detail_json!) as { result: string; steps: string[]; rotated: boolean; forward: boolean };
      expect(Object.keys(detail).sort()).toEqual(['forward', 'result', 'rotated', 'steps']);
      expect(detail.steps).toHaveLength(MAIL_WORKER_STEPS.length);
      expect(row.outcome).toBe(detail.result === 'deployed' ? 'success' : 'failure');
    }
    expect(rows.some((r) => r.outcome === 'success')).toBe(true);
    expect(rows.some((r) => r.outcome === 'failure')).toBe(true);

    // Everything the Hub wrote anywhere: every audit row, the savesphere.db outbox, the token table's non-hash columns, and every log line.
    const everything = [
      JSON.stringify(hub.hub.hub.db.prepare('SELECT * FROM audit_events').all()),
      JSON.stringify(hub.sdb.db.prepare('SELECT * FROM audit_outbox').all()),
      JSON.stringify(hub.sdb.db.prepare('SELECT id, label, prefix, scopes_json FROM ingest_tokens').all()),
      logLines.join('\n'),
    ].join('\n');
    expect(everything).not.toContain(API_TOKEN);
    expect(everything).not.toContain('MARKER');
    for (const secret of cloudflare.secrets) expect(everything).not.toContain(secret);
    expect(everything).not.toMatch(/zoneid-1|acctid-1/);
    expect(everything).not.toContain('save@example.net');
    expect(logLines.length).toBeGreaterThan(0);
  });
});

describe('the token limit', () => {
  it('answers ingest-token-limit when the Hub already holds the maximum live ingest tokens, after the Cloudflare checks and before anything is uploaded', async () => {
    reset();
    for (let i = 0; i < 40; i += 1) {
      const minted = await hub.call('POST', '/admin/ingest-tokens', { cookie: session.cookie, csrf: session.csrf, body: { label: `filler ${i}`, scopes: ['ingest:ping'] } });
      if (minted.status !== 201) break;
    }
    const res = await deploy();
    expect([res.status, res.json.result], res.raw.body).toEqual([200, 'ingest-token-limit']);
    expect(outcomes(res)).toEqual(['zone:ok', 'email-routing:ok', 'worker:skipped', 'secret:skipped', 'rule:skipped']);
    expect(cloudflare.calls).toEqual(['findZone', 'emailRoutingEnabled']);
  });
});
