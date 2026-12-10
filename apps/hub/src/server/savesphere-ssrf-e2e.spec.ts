import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SAVESPHERE_ARCHIVE_MAX_BYTES_MIN } from '@dude-devtools/contracts/hub';
import { createTestSafeFetch } from '../net/safe-fetch/safe-fetch.testing.js';
import { safeFetch } from '../net/safe-fetch/index.js';
import type { ResolveAll, SafeFetch } from '../net/safe-fetch/index.js';
import type { EnqueueInput } from '../queue/job-queue.js';
import { fakeLauncher, writeFakeYtDlp } from '../savesphere/archive/archive-fixture.js';
import { ARCHIVE_KIND } from '../savesphere/archive/archive-service.js';
import { FETCH_METADATA_KIND } from '../savesphere/capture/link-fetch-service.js';
import { OWNER } from '../savesphere/notes-fixture.js';
import { READABLE_TEXT_KIND } from '../savesphere/processing/readable-text-service.js';
import type { ApiResult } from './auth-test-helpers.js';
import { hubLoggerOptions } from './logger.js';
import { startUploadHub } from './uploads-test-helpers.js';
import type { UploadHub } from './uploads-test-helpers.js';

/**
 * The SSRF suite, end to end (32-SS3, Milestone 904, PD-190, PD-199, PD-200). The fetcher's own matrix (`net/safe-fetch/safe-fetch.matrix.spec.ts`, every address form, ports, redirects, DNS
 * rebinding, size, time) proves the guard; this spec proves it is what the JOBS use and what the owner can observe: a URL captured through `POST /api/v1/ingest/captures` that points at
 * a loopback, private, link-local or metadata address ends as `blocked` with a closed code in the metadata job, the readable-text job and the archive-original job, writes
 * `savesphere.fetch-blocked` with the host name (never an address or a URL), and no response, audit row or log line anywhere carries an internal or resolved address. No live network: every
 * name resolves through an injected resolver and every connection goes to a local fake server.
 */
const PUBLIC = '93.184.216.34';
const PRIVATE_ADDRESSES = ['10.0.0.5', '10.0.0.8', '10.9.9.9', '169.254.169.254', '192.168.1.1', '172.16.0.7'];
const logLines: string[] = [];
const queued: EnqueueInput[] = [];
const launched: string[][] = [];
const roots: string[] = [];

const seen: string[] = []; // every request the local fake web server answered
let web: http.Server;
let webPort = 0;
let hub: UploadHub;
let token: string;

/** What the Hub's fetchers use right now (a spec swaps these). Unknown names do not resolve: no live DNS. */
const current: { fetch: SafeFetch | undefined; resolve: ResolveAll } = { fetch: undefined, resolve: async () => { throw new Error('ENOTFOUND'); } };
const names = (map: Record<string, string[]>): ResolveAll => async (host) => {
  const list = map[host];
  if (list === undefined) throw new Error('ENOTFOUND');
  return list.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
};
const localFetcher = (): SafeFetch => createTestSafeFetch({ ports: [webPort], connectOverride: () => ({ address: '127.0.0.1', port: webPort }) });

const PAGE = `<!doctype html><html><head><title>Fixture page</title><meta property="og:description" content="About things"><link rel="icon" href="/icon.png"></head><body><p>${'readable text '.repeat(40)}</p></body></html>`;

beforeAll(async () => {
  web = http.createServer((req, res) => {
    seen.push(req.url ?? '/');
    const url = req.url ?? '/';
    if (url === '/page') { res.writeHead(200, { 'content-type': 'text/html' }); res.end(PAGE); return; }
    if (url === '/redir-metadata') { res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' }); res.end(); return; }
    if (url === '/redir-private-name') { res.writeHead(302, { location: `http://internal.test:${webPort}/secret` }); res.end(); return; }
    if (url === '/redir-loopback') { res.writeHead(302, { location: `http://127.0.0.1:${webPort}/secret` }); res.end(); return; }
    if (url === '/redir-chain') { res.writeHead(302, { location: `http://pub.test:${webPort}/redir-metadata` }); res.end(); return; }
    res.writeHead(404, { 'content-type': 'text/html' }); res.end('<html>none</html>');
  });
  await new Promise<void>((resolve) => web.listen(0, '127.0.0.1', resolve));
  webPort = (web.address() as AddressInfo).port;

  hub = await startUploadHub({
    saveSphere: true,
    rateLimit: { flood: { perMinute: 6_000_000, burst: 1_000_000 }, read: { perMinute: 6_000_000, burst: 1_000_000 }, ingestToken: { perMinute: 6_000_000, burst: 1_000_000 }, ingestUpload: { perMinute: 6_000_000, burst: 1_000_000 }, ingestFailure: { perMinute: 6_000_000, burst: 1_000_000 } },
    logger: hubLoggerOptions({ write: (chunk: string) => { logLines.push(chunk); } }, { DUDE_HUB_LOG_LEVEL: 'trace' }),
    linkFetch: {
      enqueue: (input) => { queued.push(input); return { id: `job-${queued.length}`, created: true }; },
      fetch: (url, options) => (current.fetch ?? safeFetch)(url, options),
      resolveAll: (host) => current.resolve(host),
    },
    readableText: {
      fetch: (url, options) => (current.fetch ?? safeFetch)(url, options),
      resolveAll: (host) => current.resolve(host),
      extract: async () => ({ ok: false, reason: 'no-article', retryable: false }),
    },
    archive: {
      enqueue: (input) => { queued.push(input); return { id: `job-${queued.length}`, created: true }; },
      launch: (script, args) => { launched.push(args); return fakeLauncher(script, args); },
      resolveAll: (host) => current.resolve(host),
      pollMs: 100,
    },
  });
  const minted = await hub.call('POST', '/admin/ingest-tokens', { cookie: hub.owner.cookie, csrf: hub.owner.csrf, body: { label: 'ssrf', scopes: ['ingest:capture'] } });
  expect(minted.status, minted.raw.body).toBe(201);
  token = minted.json.secret as string;
});
afterAll(async () => {
  await hub.close();
  web.closeAllConnections();
  await new Promise((resolve) => web.close(resolve));
  for (const root of roots) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

let counter = 0;
const key = (): string => `ssrf${Date.now().toString(36)}${(counter += 1).toString(36)}${'z'.repeat(10)}`;
const owner = (method: string, p: string, body?: unknown): Promise<ApiResult> => hub.call(method, p, { cookie: hub.owner.cookie, csrf: hub.owner.csrf, ...(body === undefined ? {} : { body }) });
const hubAudit = (event: string): Array<{ detail_json: string; outcome: string; actor_kind: string }> =>
  hub.hub.hub.db.prepare('SELECT detail_json, outcome, actor_kind FROM audit_events WHERE event = ? ORDER BY seq').all(event) as never;
const bookmarkRow = (itemId: string): { fetch_state: string; fetch_error: string | null; archive_state: string; archive_error: string | null } =>
  hub.sdb.db.prepare('SELECT fetch_state, fetch_error, archive_state, archive_error FROM bookmarks WHERE item_id = ?').get(itemId) as never;

/** Captures a URL through the ingest route, as a script would. */
async function captureViaIngest(url: string): Promise<string> {
  const res = await hub.call('POST', '/ingest/captures', { bearer: token, noOrigin: true, body: { idempotencyKey: key(), channel: 'ingest', url } });
  expect(res.status, `${url}: ${res.raw.body}`).toBe(201);
  // Nothing about the target comes back to the capturing client.
  expect(Object.keys(res.json as object).sort()).toEqual(['channel', 'duplicate', 'itemId', 'key', 'outcome']);
  return res.json.itemId as string;
}

/** Runs what the queue would: the jobs enqueued so far, each once, in order (a job may enqueue another). */
async function drain(): Promise<Array<{ kind: string; data: unknown }>> {
  const results: Array<{ kind: string; data: unknown }> = [];
  while (queued.length > 0) {
    const job = queued.shift()!;
    const outcome = job.kind === FETCH_METADATA_KIND ? await hub.ss!.linkFetch.run(job.payload, 1)
      : job.kind === READABLE_TEXT_KIND ? await hub.ss!.readableText!.run(job.payload, 1)
        : job.kind === ARCHIVE_KIND ? await hub.ss!.archive!.run(job.payload, 1)
          : (() => { throw new Error(`unexpected job ${job.kind}`); })();
    results.push({ kind: job.kind, data: outcome });
  }
  return results;
}

const CLOSED_GUARD_CODES = ['scheme', 'port', 'userinfo', 'host-name', 'address', 'bad-url', 'bad-redirect', 'too-many-redirects'];
const IP_PATTERN = /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/;

describe('the metadata job refuses every internal target a script can capture', () => {
  const CASES: Array<[string, string, string]> = [
    ['loopback literal', 'http://127.0.0.1/admin', 'address'],
    ['loopback with a port', 'http://127.0.0.1:8443/', 'port'],
    ['the name localhost', 'http://localhost/', 'host-name'],
    ['loopback IPv6', 'http://[::1]/', 'address'],
    ['IPv4-mapped IPv6 loopback', 'http://[::ffff:127.0.0.1]/', 'address'],
    ['the cloud metadata address', 'http://169.254.169.254/latest/meta-data/', 'address'],
    ['a private /8 literal', 'http://10.0.0.5/', 'address'],
    ['a private /16 literal', 'http://192.168.1.1/', 'address'],
    ['a private /12 literal', 'http://172.16.0.7/', 'address'],
    ['an octal and hex loopback', 'http://0x7f.1/', 'address'],
    ['a decimal loopback', 'http://2130706433/decimal', 'address'],
    ['a name that resolves privately', 'http://internal.test/', 'address'],
    ['a name that resolves to public AND private addresses', 'http://mixed.test/', 'address'],
    ['a name that resolves to the metadata address', 'http://meta.test/', 'address'],
    ['credentials in the URL', 'https://user:pw@pub.test/', 'userinfo'],
    ['a non-web port on a public name', 'http://pub.test:22/', 'port'],
    ['a .local name', 'http://printer.local/', 'host-name'],
  ];

  beforeAll(() => {
    current.fetch = undefined; // the PRODUCTION fetcher: no relaxation switch exists
    current.resolve = names({ 'internal.test': ['10.0.0.5'], 'mixed.test': [PUBLIC, '10.0.0.8'], 'meta.test': ['169.254.169.254'], 'pub.test': [PUBLIC], 'printer.local': ['192.168.1.1'] });
  });

  it.each(CASES)('%s (%s) ends blocked with a closed code, audits the refusal by host name, and never connects', async (_label, url, expectedCode) => {
    const before = hubAudit('savesphere.fetch-blocked').length;
    const seenBefore = seen.length;
    const itemId = await captureViaIngest(url);
    const [metadata] = await drain();
    expect(metadata!.kind).toBe(FETCH_METADATA_KIND);
    const row = bookmarkRow(itemId);
    expect(row.fetch_state, JSON.stringify(metadata)).toBe('blocked');
    expect(CLOSED_GUARD_CODES).toContain(row.fetch_error);
    expect(row.fetch_error).toBe(expectedCode);
    // The job result is the same neutral sentence: no URL, no address.
    expect(JSON.stringify(metadata)).not.toMatch(IP_PATTERN);
    expect(JSON.stringify(metadata)).not.toContain('printer.local');
    const rows = hubAudit('savesphere.fetch-blocked');
    expect(rows.length).toBeGreaterThan(before);
    const detail = JSON.parse(rows.at(-1)!.detail_json) as Record<string, unknown>;
    expect(detail).toMatchObject({ itemId, reason: expectedCode });
    expect(Object.keys(detail).every((k) => ['itemId', 'reason', 'hop', 'host', 'literal', 'outboxRef'].includes(k))).toBe(true);
    expect(rows.at(-1)).toMatchObject({ outcome: 'denied', actor_kind: 'system' });
    expect(typeof detail.host === 'string' ? IP_PATTERN.test(detail.host as string) : false).toBe(false);
    expect(seen.length).toBe(seenBefore); // nothing reached the fake web server
  });

  it('the readable-text job refuses the same targets: a manual run for each ends blocked, audits, and never reaches the extractor', async () => {
    const itemIds = await Promise.all(['http://10.0.0.5/', 'http://internal.test/', 'http://[::1]/', 'http://169.254.169.254/latest/meta-data/'].map(captureViaIngest));
    await drain(); // the metadata jobs (all blocked, so none queued a snapshot)
    const before = hubAudit('savesphere.fetch-blocked').length;
    for (const itemId of itemIds) {
      const outcome = await hub.ss!.readableText!.run({ itemId, manual: true }, 1);
      expect(outcome.data).toMatchObject({ state: 'failed', code: 'blocked' });
      expect(JSON.stringify(outcome)).not.toMatch(IP_PATTERN);
    }
    expect(hubAudit('savesphere.fetch-blocked').length).toBe(before + itemIds.length);
    expect(hub.sdb.db.prepare("SELECT COUNT(*) AS n FROM derived_artifacts WHERE kind = 'readable-text'").get()).toEqual({ n: 0 });
  });

  it('the owner reads a blocked bookmark through the API and sees the closed state only: no address, no resolved name, no hop list', async () => {
    const itemId = await captureViaIngest('http://internal.test/private-path');
    await drain();
    const view = await owner('GET', `/savesphere/bookmarks/${itemId}`);
    expect(view.status, view.raw.body).toBe(200);
    expect(view.json.bookmark ?? view.json).toMatchObject({ fetchState: 'blocked', fetchError: 'address' });
    for (const res of [view, await owner('GET', `/savesphere/items/${itemId}`), await owner('GET', '/savesphere/inbox?limit=200'), await owner('GET', '/savesphere/items?type=bookmark&limit=200')]) {
      expect(res.raw.body).not.toMatch(IP_PATTERN.source.replace(/\\b/g, ''));
      expect(res.raw.body).not.toContain('"hops"');
    }
  });
});

describe('a redirect to an internal address is refused at the hop, before any connection', () => {
  beforeAll(() => {
    current.fetch = localFetcher();
    current.resolve = names({ 'pub.test': [PUBLIC], 'internal.test': ['10.0.0.5'] });
  });

  it.each([
    ['the metadata address', 'redir-metadata'],
    ['a private name', 'redir-private-name'],
    ['loopback', 'redir-loopback'],
    ['a chain that ends at the metadata address', 'redir-chain'],
  ])('%s: the page job ends blocked at hop >= 1, the target is never requested, and the audit row names no address', async (_label, route) => {
    const seenBefore = seen.length;
    const itemId = await captureViaIngest(`http://pub.test:${webPort}/${route}`);
    const results = await drain();
    expect(results[0]!.kind).toBe(FETCH_METADATA_KIND);
    expect(bookmarkRow(itemId)).toMatchObject({ fetch_state: 'blocked', fetch_error: expect.stringMatching(/^(address)$/) });
    const detail = JSON.parse(hubAudit('savesphere.fetch-blocked').at(-1)!.detail_json) as { hop: number; reason: string };
    expect(detail.hop).toBeGreaterThanOrEqual(1);
    // Only the redirecting hop(s) reached the fake web server, never `/secret` or the metadata path.
    const requested = seen.slice(seenBefore);
    expect(requested.every((u) => u.startsWith('/redir-'))).toBe(true);
    expect(requested.includes('/secret')).toBe(false);
    // The readable-text job refetches through the same guard.
    const text = await hub.ss!.readableText!.run({ itemId, manual: true }, 1);
    expect(text.data).toMatchObject({ code: 'blocked' });
    expect(seen.slice(seenBefore).includes('/secret')).toBe(false);
  });
});

describe('DNS rebinding: the first resolution is pinned, a later one is never trusted, and a private answer is refused', () => {
  it('a name that answers public first and private second fetches the page from the PINNED public answer, and the second lookup (the icon) is refused and audited, never connected', async () => {
    let lookups = 0;
    const seenBefore = seen.length;
    current.fetch = localFetcher();
    current.resolve = async (host) => {
      if (host !== 'rebind.test') throw new Error('ENOTFOUND');
      lookups += 1;
      return [{ address: lookups === 1 ? PUBLIC : '10.9.9.9', family: 4 }];
    };
    const blockedBefore = hubAudit('savesphere.fetch-blocked').length;
    const itemId = await captureViaIngest(`http://rebind.test:${webPort}/page`);
    await drain();
    expect(bookmarkRow(itemId)).toMatchObject({ fetch_state: 'done', fetch_error: null });
    expect(lookups).toBeGreaterThanOrEqual(2); // the page and its icon each resolve once; no fetch resolves twice
    const requested = seen.slice(seenBefore);
    expect(requested).toContain('/page');
    expect(requested).not.toContain('/icon.png'); // the second resolution was private: refused before any connection
    const rows = hubAudit('savesphere.fetch-blocked').slice(blockedBefore).map((r) => JSON.parse(r.detail_json) as { itemId: string; reason: string; host?: string });
    expect(rows.some((r) => r.itemId === itemId && r.reason === 'address' && r.host === 'rebind.test')).toBe(true);
  });

  it('a name that answers private first is refused outright (and the same name answering public later does not matter: the decision is per fetch)', async () => {
    let lookups = 0;
    const seenBefore = seen.length;
    current.fetch = localFetcher();
    current.resolve = async (host) => {
      if (host !== 'rebind-first.test') throw new Error('ENOTFOUND');
      lookups += 1;
      return [{ address: lookups === 1 ? '10.9.9.9' : PUBLIC, family: 4 }];
    };
    const itemId = await captureViaIngest(`http://rebind-first.test:${webPort}/page`);
    await drain();
    expect(bookmarkRow(itemId)).toMatchObject({ fetch_state: 'blocked', fetch_error: 'address' });
    expect(seen.slice(seenBefore)).toEqual([]);
  });
});

describe('what the owner can observe never includes a resolved or connected address', () => {
  it('a successful fetch (served by the local fake server through a "public" answer) leaves no address in the bookmark view, the item, the inbox, the search, the job result, the audit rows or the log', async () => {
    current.fetch = localFetcher();
    current.resolve = names({ 'pub.test': [PUBLIC] });
    const itemId = await captureViaIngest(`http://pub.test:${webPort}/page`);
    const results = await drain();
    expect(bookmarkRow(itemId)).toMatchObject({ fetch_state: 'done' });
    const readable = results.find((r) => r.kind === READABLE_TEXT_KIND);
    expect(readable).toBeDefined(); // the snapshot job ran through the same guarded fetcher (its stand-in extractor found no article)
    // (The lists also hold the OTHER bookmarks the script captured, whose own literal addresses are the owner's data: look at this item's entry only.)
    const only = (res: ApiResult, pick: (json: any) => unknown): string => JSON.stringify(pick(res.json));
    const views = [
      only(await owner('GET', `/savesphere/bookmarks/${itemId}`), (j) => j),
      only(await owner('GET', `/savesphere/items/${itemId}`), (j) => j),
      only(await owner('GET', '/savesphere/inbox?limit=200'), (j) => j.entries.filter((e: { item: { id: string } }) => e.item.id === itemId)),
      only(await owner('GET', '/savesphere/search?q=fixture&type=bookmark'), (j) => j.results.filter((r: { item: { id: string } }) => r.item.id === itemId)),
      only(await owner('GET', '/savesphere/items?type=bookmark&limit=200'), (j) => j.items.filter((i: { id: string }) => i.id === itemId)),
    ];
    for (const body of views) {
      expect(body.length, 'the item is in the view').toBeGreaterThan(20);
      for (const address of [PUBLIC, '127.0.0.1', ...PRIVATE_ADDRESSES]) expect(body, `view contains ${address}`).not.toContain(address);
      expect(body).not.toContain('"hops"');
      expect(body).not.toContain('connectedTo');
    }
    expect(JSON.stringify(results)).not.toContain(PUBLIC);
    expect(JSON.stringify(results)).not.toContain('127.0.0.1');
  });

  it('after every capture above: the Hub log, the Hub audit log and the savesphere audit outbox hold no internal or resolved address and no captured URL', () => {
    const outbox = JSON.stringify(hub.sdb.db.prepare('SELECT event, payload_json FROM audit_outbox').all());
    const hubRows = JSON.stringify(hub.hub.hub.db.prepare('SELECT event, detail_json FROM audit_events').all());
    const log = logLines.join('');
    expect(log.length).toBeGreaterThan(500);
    for (const [where, haystack] of [['log', log], ['audit outbox', outbox], ['hub audit', hubRows]] as const) {
      for (const address of [PUBLIC, ...PRIVATE_ADDRESSES]) expect(haystack.includes(address), `${where} contains ${address}`).toBe(false);
      for (const fragment of ['latest/meta-data', 'http://127.0.0.1/admin', 'private-path', '/secret', 'user:pw']) expect(haystack.includes(fragment), `${where} contains ${fragment}`).toBe(false);
    }
    for (const row of hubAudit('savesphere.fetch-blocked')) {
      const detail = JSON.parse(row.detail_json) as Record<string, unknown>;
      expect(IP_PATTERN.test(JSON.stringify(detail))).toBe(false);
    }
  });
});

describe('the archive-original job: a closed host list, an address check, and nothing is spawned for an internal target', () => {
  let work: string;
  beforeAll(async () => {
    work = mkdtempSync(path.join(os.tmpdir(), 'ss3-ssrf-archive-'));
    roots.push(work);
    const script = writeFakeYtDlp(work, 'ok');
    await hub.ss!.archive!.updateSettings({ enabled: true, ytDlpPath: script, jsRuntimePath: process.execPath, ffmpegPath: null, maxBytes: SAVESPHERE_ARCHIVE_MAX_BYTES_MIN, timeoutSeconds: 120 }, OWNER);
    current.fetch = undefined;
  });

  it.each([
    ['a loopback literal', 'http://127.0.0.1/watch?v=1'],
    ['the metadata address', 'http://169.254.169.254/latest/meta-data/'],
    ['a private literal', 'http://10.0.0.8/video'],
    ['a name that only looks like a listed host', 'https://youtube.com.evil.test/watch?v=1'],
    ['a listed host on a non-web port', 'https://www.youtube.com:8443/watch?v=1'],
  ])('%s is refused (host-not-allowed), audited as an archive refusal, and yt-dlp is never started', async (_label, url) => {
    const itemId = await captureViaIngest(url);
    queued.length = 0; // the metadata job is not under test here
    const startedBefore = launched.length;
    const result = hub.ss!.archive!.request(itemId, OWNER);
    await drain();
    expect(result.archiveState === 'refused' || bookmarkRow(itemId).archive_state === 'refused').toBe(true);
    expect(bookmarkRow(itemId).archive_error).toMatch(/^(host-not-allowed|address)$/);
    expect(launched.length).toBe(startedBefore);
    const refusals = hubAudit('savesphere.archive-refused');
    expect(JSON.parse(refusals.at(-1)!.detail_json)).toMatchObject({ itemId });
    expect(refusals.at(-1)!.detail_json).not.toMatch(IP_PATTERN);
  });

  it('a listed host whose name resolves to an internal address (or to public AND internal addresses) is refused at the entry check as `address`, audits fetch-blocked by host name, and starts no process', async () => {
    for (const answers of [['10.0.0.8'], [PUBLIC, '10.0.0.8'], ['169.254.169.254']]) {
      current.resolve = async () => answers.map((address) => ({ address, family: 4 as const }));
      const itemId = await captureViaIngest(`https://www.youtube.com/watch?v=${key().slice(-8)}`);
      queued.length = 0;
      const startedBefore = launched.length;
      const blockedBefore = hubAudit('savesphere.fetch-blocked').length;
      hub.ss!.archive!.request(itemId, OWNER);
      await drain();
      expect(bookmarkRow(itemId)).toMatchObject({ archive_state: 'refused', archive_error: 'address' });
      expect(launched.length).toBe(startedBefore);
      const blocked = hubAudit('savesphere.fetch-blocked').slice(blockedBefore).map((r) => JSON.parse(r.detail_json) as { itemId: string; reason: string; host?: string });
      expect(blocked).toEqual([expect.objectContaining({ itemId, reason: 'address', host: 'www.youtube.com' })]);
      expect(JSON.stringify(blocked)).not.toMatch(IP_PATTERN);
    }
    // Control: a listed host with a public answer does start yt-dlp (the fake), so the refusals above are the guard and not a broken fixture.
    current.resolve = async () => [{ address: PUBLIC, family: 4 }];
    const itemId = await captureViaIngest(`https://www.youtube.com/watch?v=${key().slice(-8)}`);
    queued.length = 0;
    const startedBefore = launched.length;
    hub.ss!.archive!.request(itemId, OWNER);
    await drain();
    expect(launched.length).toBeGreaterThan(startedBefore);
    expect(bookmarkRow(itemId).archive_state).toBe('done');
  });
});
