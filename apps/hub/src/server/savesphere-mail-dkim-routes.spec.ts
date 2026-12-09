import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDkimVerifier } from '../savesphere/mail/dkim-verifier.js';
import { ed25519, fakeDns, plainMessage, signed } from '../savesphere/mail/dkim-fixtures.js';
import { createMailParser } from '../savesphere/mail/mail-parser.js';
import { createMailSlots } from '../savesphere/mail/mail-slots.js';
import { buildTestExtractionBundle, testExtractionCommand } from '../savesphere/processing/test-extraction-bundle.js';
import { createWorkerPool } from '../workers/worker-pool.js';
import type { WorkerPool, WorkerRunRequest, WorkerRunner } from '../workers/worker-pool.js';
import { startUploadHub } from './uploads-test-helpers.js';
import type { UploadHub } from './uploads-test-helpers.js';

/**
 * `POST /api/v1/ingest/mail` with the REAL mail pipeline (Milestone 906 part A, PD-192): the real worker-pool parser and the real DKIM verifier (a child process of the pool, `mailauth` strict) over a
 * FAKE key resolver, so the route's authentication is proved end to end and no spec asks DNS anything. Messages are signed with throwaway keys. The authentication rule: an authenticated sender
 * is a Hub DKIM pass aligned with the From domain OR the Worker's `dmarc=pass`; a DNS failure with neither is a 5xx the Worker retries; anything else is a dropped 200.
 */
const GENEROUS = { perMinute: 6_000_000, burst: 1_000_000 };
const scratch = mkdtempSync(path.join(os.tmpdir(), 'ss-mail-dkim-'));
let bundle: string;
let pool: WorkerPool;
let hub: UploadHub;
let token: string;
const dns = fakeDns();
const kinds: string[] = [];
let calls: WorkerRunRequest[] = [];
let counter = 0;

beforeAll(async () => {
  bundle = await buildTestExtractionBundle();
  pool = createWorkerPool({ scratchRoot: path.join(scratch, 'workers'), command: testExtractionCommand(bundle), crashBackoff: { baseMs: 1, maxMs: 5 }, size: 2 });
  await pool.start();
  const runner: WorkerRunner = { run: (request, options) => { kinds.push(request.kind); calls.push(request); return pool.run(request, options); }, shutdown: () => pool.shutdown() };
  const slots = createMailSlots();
  hub = await startUploadHub({
    saveSphere: true,
    mail: {
      parse: createMailParser({ workers: runner, workDir: path.join(scratch, 'work'), slots }),
      dkim: createDkimVerifier({ workers: runner, workDir: path.join(scratch, 'work'), slots, resolveTxt: dns.resolveTxt }),
    },
    rateLimit: { flood: GENEROUS, read: GENEROUS, ingestToken: GENEROUS, ingestMail: GENEROUS, ingestFailure: GENEROUS },
  });
  const minted = await hub.call('POST', '/admin/ingest-tokens', { cookie: hub.owner.cookie, csrf: hub.owner.csrf, body: { label: 'dkim suite', scopes: ['ingest:mail'] } });
  token = minted.json.secret as string;
  const put = await hub.call('PUT', '/savesphere/settings/mail-allowlist', { cookie: hub.owner.cookie, csrf: hub.owner.csrf, body: { entries: ['alice@example.test'] } });
  expect(put.status, put.raw.body).toBe(200);
}, 120_000);
afterAll(async () => {
  await hub.close();
  await pool.shutdown();
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const owner = (method: string, p: string): ReturnType<UploadHub['call']> => hub.call(method, p, { cookie: hub.owner.cookie, csrf: hub.owner.csrf });
const mailStats = async (): Promise<Record<string, any>> => (await owner('GET', '/savesphere/settings/mail')).json;
const hubAudit = (event: string): Array<{ detail_json: string }> => hub.hub.hub.db.prepare('SELECT detail_json FROM audit_events WHERE event = ? ORDER BY seq').all(event) as never;

/** A message from the allowlisted sender with a fresh Message-ID (so no spec is a replay of another). */
const unsigned = (from = 'Alice Example <alice@example.test>'): string => plainMessage({ from, messageId: `<dkim-${(counter += 1)}-${Date.now().toString(36)}@example.test>`, subject: `DKIM route ${counter}` });
const signedBy = (options: Parameters<typeof signed>[1] = {}, from?: string): Promise<string> => signed(unsigned(from), { domain: 'example.test', ...options });

async function post(raw: string, cfAuth: string): Promise<{ status: number; headers: Record<string, unknown>; json: any }> {
  const bytes = Buffer.from(raw, 'latin1');
  const res = await hub.hub.app.inject({
    method: 'POST', url: '/api/v1/ingest/mail', payload: bytes,
    headers: { host: `127.0.0.1:${hub.hub.port}`, authorization: `Bearer ${token}`, 'content-type': 'message/rfc822', 'x-dude-cf-auth': cfAuth, 'x-dude-raw-size': String(bytes.byteLength) },
  });
  let json: unknown = null;
  try { json = JSON.parse(res.body); } catch { /* not JSON */ }
  return { status: res.statusCode, headers: res.headers as Record<string, unknown>, json };
}

describe("the route authenticates by the Hub's own DKIM and by the Worker's verdict", () => {
  it('a DKIM pass aligned with the From domain authenticates WITHOUT a Worker verdict (unavailable), by dkim, through the real child process', async () => {
    kinds.length = 0;
    const res = await post(await signedBy(), 'unavailable');
    expect([res.status, res.json.result]).toEqual([201, 'accepted']);
    expect(kinds).toEqual(['mail.parse', 'mail.dkim']);
    expect(hubAudit('savesphere.mail-received').at(-1)!.detail_json).toContain('"by":"dkim"');
  }, 60_000);

  it('the same with ed25519, and with a subdomain signer (relaxed alignment: the organizational domain)', async () => {
    const ed = await post(await signedBy({ selector: 'ed', key: ed25519 }), 'dmarc=none');
    expect([ed.status, ed.json.result]).toEqual([201, 'accepted']);
    const sub = await post(await signed(unsigned('Alice Example <alice@mail.example.org>'), { domain: 'mail.example.org' }), 'unavailable');
    // The sender is not on the allowlist (only alice@example.test is), but authentication came first: it is the allowlist that says no.
    expect([sub.status, sub.json]).toMatchObject([200, { result: 'dropped', reason: 'sender-not-allowed' }]);
  }, 60_000);

  it('the Worker dmarc=pass alone still authenticates (an unsigned message), and then the Hub starts no DKIM work at all', async () => {
    kinds.length = 0;
    dns.asked.length = 0;
    const res = await post(unsigned(), 'dmarc=pass');
    expect([res.status, res.json.result]).toEqual([201, 'accepted']);
    expect(kinds).toEqual(['mail.parse']);
    expect(dns.asked).toEqual([]);
    expect(hubAudit('savesphere.mail-received').at(-1)!.detail_json).toContain('"by":"worker-dmarc"');
  }, 60_000);

  it('a DKIM failure (a tampered body) with no Worker verdict is dropped as unauthenticated, counted, and answered 200 (no backscatter)', async () => {
    const before = (await mailStats()).dropped.unauthenticated as number;
    const tampered = (await signedBy()).replace('This is the body.', 'This is the EVIL body.');
    const res = await post(tampered, 'dmarc=none');
    expect([res.status, res.json]).toMatchObject([200, { result: 'dropped', reason: 'unauthenticated' }]);
    expect(((await mailStats()).dropped.unauthenticated as number) - before).toBe(1);
  }, 60_000);

  it('a tampered header, an l= signature with appended text, a missing key and a rotated key are all dropped unauthenticated (permanent: 200, never a retry)', async () => {
    const cases: Array<[string, string]> = [
      ['header', (await signedBy()).replace(/Subject: DKIM route (\d+)/, 'Subject: DKIM routE $1')],
      ['l=', `${await signedBy({ canonicalization: 'simple/simple', maxBodyLength: 10 })}ATTACKER: click https://evil.example/pay\r\n`],
      ['missing key', await signedBy({ selector: 'gone' })],
      ['rotated key', await signedBy({ selector: 'rotated' })],
    ];
    for (const [label, raw] of cases) {
      const res = await post(raw, 'unavailable');
      expect([label, res.status, res.json.result, res.json.reason]).toEqual([label, 200, 'dropped', 'unauthenticated']);
    }
  }, 120_000);

  it("a valid signature of ANOTHER domain (a forwarder or a spoofer's own domain) does not authenticate the From domain", async () => {
    const res = await post(await signedBy({ domain: 'other.example' }), 'unavailable');
    expect([res.status, res.json.reason]).toEqual([200, 'unauthenticated']);
  }, 60_000);
});

describe('a DNS failure is transient', () => {
  it('answers 5xx with Retry-After so the Worker retries, counts nothing as dropped, and the retry succeeds once DNS answers', async () => {
    const raw = await signedBy();
    const before = await mailStats();
    dns.fail.set('rsa._domainkey.example.test', 'timeout');
    try {
      const res = await post(raw, 'unavailable');
      expect([res.status, res.headers['retry-after']]).toEqual([503, '30']);
      expect(res.json).toMatchObject({ error: { reason: 'unavailable' } });
    } finally {
      dns.fail.clear();
    }
    expect((await mailStats()).dropped).toEqual(before.dropped);
    const retry = await post(raw, 'unavailable');
    expect([retry.status, retry.json.result]).toEqual([201, 'accepted']);
  }, 60_000);

  it('is retried ONLY when the Worker verdict did not already authenticate the sender', async () => {
    dns.fail.set('rsa._domainkey.example.test', 'servfail');
    try {
      const raw = await signedBy();
      expect((await post(raw, 'dmarc=none')).status).toBe(503);
      expect((await post(raw, 'dmarc=fail')).status).toBe(503);
      const authenticated = await post(raw, 'dmarc=pass');
      expect([authenticated.status, authenticated.json.result]).toEqual([201, 'accepted']);
    } finally {
      dns.fail.clear();
    }
  }, 60_000);

  it('is not retried for a sender nobody listed: a retry could not change the answer', async () => {
    dns.fail.set('rsa._domainkey.example.test', 'timeout');
    try {
      const res = await post(await signedBy({}, 'Mallory <mallory@example.test>'), 'unavailable');
      expect([res.status, res.json.reason]).toEqual([200, 'unauthenticated']);
    } finally {
      dns.fail.clear();
    }
  }, 60_000);

  it('a failed key lookup of one signature does not matter when another aligned signature passes', async () => {
    dns.fail.set('rsa._domainkey.other.example', 'timeout');
    try {
      const raw = await signed(await signedBy(), { domain: 'other.example' });
      const res = await post(raw, 'unavailable');
      expect([res.status, res.json.result]).toEqual([201, 'accepted']);
    } finally {
      dns.fail.clear();
    }
  }, 60_000);
});

describe('the DKIM child process', () => {
  it('runs under the mail limits: 15 s wall clock, the mail heap ceiling, and no message text or address in any audit row', async () => {
    calls = [];
    const res = await post(await signedBy(), 'unavailable');
    expect(res.status).toBe(201);
    const dkimCall = calls.find((c) => c.kind === 'mail.dkim');
    expect(dkimCall).toMatchObject({ timeoutMs: 15_000, memoryLimitMb: 256 });
    const audits = JSON.stringify([...hubAudit('savesphere.mail-received'), ...hubAudit('savesphere.mail-dropped')]);
    expect(audits).not.toContain('alice@');
    expect(audits).not.toContain('DKIM route');
    expect(audits).not.toContain('example.test');
  }, 60_000);
});
