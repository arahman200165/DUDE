import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createGraphClient, extractOneNoteResources, GraphError, parseRetryAfter } from '../src/graph-client.ts';

/** Local fake Graph. `handler(req, res, state)` scripts the responses; every request is recorded. */
async function fake(handler) {
  const log = [];
  const server = http.createServer((req, res) => {
    log.push({ method: req.method, url: req.url, headers: req.headers });
    handler(req, res, log);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { origin, base: `${origin}/v1.0`, log, close: () => new Promise((r) => server.close(r)) };
}
const send = (res, status, body, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
const client = (base, extra = {}) => { const sleeps = []; const c = createGraphClient({ baseUrl: base, getToken: async () => 'tok', sleep: async (ms) => { sleeps.push(ms); }, random: () => 0.5, ...extra }); return { c, sleeps }; };

test('@odata.nextLink paging follows every page and sends the bearer token', async () => {
  const s = await fake((req, res) => {
    if (req.url === '/v1.0/me/onenote/notebooks') return send(res, 200, { value: [{ id: 'n1', displayName: 'A' }], '@odata.nextLink': `${s.base}/me/onenote/notebooks?$skip=1` });
    return send(res, 200, { value: [{ id: 'n2', displayName: 'B' }] });
  });
  const { c } = client(s.base);
  assert.deepEqual((await c.listNotebooks()).map((n) => n.id), ['n1', 'n2']);
  assert.ok(s.log.every((r) => r.headers.authorization === 'Bearer tok'));
  await s.close();
});

test('a nextLink on another origin is refused and that origin never sees the token', async () => {
  const evil = await fake((req, res) => send(res, 200, { value: [] }));
  const s = await fake((req, res) => send(res, 200, { value: [{ id: 'x' }], '@odata.nextLink': `${evil.origin}/steal` }));
  const { c } = client(s.base);
  await assert.rejects(c.listNotebooks(), (e) => e instanceof GraphError && e.code === 'CrossOriginRefused');
  assert.equal(evil.log.length, 0);
  await s.close(); await evil.close();
});

test('429 with Retry-After (seconds) waits exactly that long, then succeeds', async () => {
  let n = 0;
  const s = await fake((req, res) => (n++ < 2 ? send(res, 429, { error: { code: 'TooManyRequests', message: 'slow' } }, { 'retry-after': '7' }) : send(res, 200, { value: [] })));
  const throttles = [];
  const { c, sleeps } = client(s.base, { onThrottle: (i) => throttles.push(i) });
  await c.listNotebooks();
  assert.deepEqual(sleeps, [7000, 7000]);
  assert.deepEqual(throttles.map((t) => t.source), ['retry-after', 'retry-after']);
  await s.close();
});

test('Retry-After as an HTTP-date is honoured', () => {
  const now = Date.parse('2026-12-07T10:00:00Z');
  assert.equal(parseRetryAfter('Mon, 07 Dec 2026 10:00:09 GMT', now), 9000);
  assert.equal(parseRetryAfter('3', now), 3000);
  assert.equal(parseRetryAfter(null, now), null);
  assert.equal(parseRetryAfter('garbage', now), null);
});

test('429 WITHOUT Retry-After (OneNote documents none) uses capped exponential backoff', async () => {
  let n = 0;
  const s = await fake((req, res) => (n++ < 3 ? send(res, 429, {}) : send(res, 200, { value: [] })));
  const throttles = [];
  const { c, sleeps } = client(s.base, { baseDelayMs: 100, maxDelayMs: 300, onThrottle: (i) => throttles.push(i.source) });
  await c.listNotebooks();
  // equal jitter with random()=0.5: 0.75 * min(max, base*2^attempt) -> 75, 150, 225 (capped at 300)
  assert.deepEqual(sleeps, [75, 150, 225]);
  assert.deepEqual(throttles, ['backoff', 'backoff', 'backoff']);
  await s.close();
});

test('retries stop after maxRetries and surface a GraphError with the code', async () => {
  const s = await fake((req, res) => send(res, 429, { error: { code: 'activityLimitReached', message: 'throttled' } }, { 'retry-after': '1' }));
  const { c, sleeps } = client(s.base, { maxRetries: 2 });
  await assert.rejects(c.listNotebooks(), (e) => e.status === 429 && e.code === 'activityLimitReached');
  assert.equal(sleeps.length, 2);
  assert.equal(s.log.length, 3);
  await s.close();
});

test('503 is retried', async () => {
  let n = 0;
  const s = await fake((req, res) => (n++ === 0 ? send(res, 503, {}) : send(res, 200, { value: [] })));
  const { c } = client(s.base);
  await c.listNotebooks();
  assert.equal(s.log.length, 2);
  await s.close();
});

test('401 triggers exactly one forced token refresh, then succeeds', async () => {
  const s = await fake((req, res) => (req.headers.authorization === 'Bearer fresh' ? send(res, 200, { value: [] }) : send(res, 401, { error: { code: 'InvalidAuthenticationToken', message: 'expired' } })));
  const calls = [];
  const c = createGraphClient({ baseUrl: s.base, getToken: async (o) => { calls.push(!!o?.forceRefresh); return o?.forceRefresh ? 'fresh' : 'stale'; }, sleep: async () => {} });
  await c.listNotebooks();
  assert.deepEqual(calls, [false, true]);
  await s.close();
});

test('a persistent 401 does not loop', async () => {
  const s = await fake((req, res) => send(res, 401, { error: { code: 'InvalidAuthenticationToken', message: 'nope' } }));
  const { c } = client(s.base);
  await assert.rejects(c.listNotebooks(), (e) => e.status === 401);
  assert.equal(s.log.length, 2);
  await s.close();
});

test('mail delta: initial rounds across nextLink, then incremental round with updates and @removed, tokens treated as opaque', async () => {
  const s = await fake((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/v1.0/me/mailFolders/inbox/messages/delta' && !u.searchParams.get('$deltatoken')) {
      if (!u.searchParams.get('$skiptoken')) return send(res, 200, { value: [{ id: 'm1', categories: ['SaveSphere'] }], '@odata.nextLink': `${s.base}/me/mailFolders/inbox/messages/delta?$skiptoken=S1` });
      return send(res, 200, { value: [{ id: 'm2', categories: [] }], '@odata.deltaLink': `${s.base}/me/mailFolders/inbox/messages/delta?$deltatoken=D1` });
    }
    if (u.searchParams.get('$deltatoken') === 'D1') return send(res, 200, { value: [{ id: 'm2', categories: ['SaveSphere'] }, { id: 'm1', '@removed': { reason: 'deleted' } }], '@odata.deltaLink': `${s.base}/me/mailFolders/inbox/messages/delta?$deltatoken=D2` });
    return send(res, 404, {});
  });
  const { c } = client(s.base);
  const start = c.mailDeltaStart('inbox', { maxPageSize: 25 });
  const r1 = await c.mailDelta(start.path, start.headers);
  assert.deepEqual(r1.items.map((m) => m.id), ['m1', 'm2']);
  assert.equal(r1.deltaLink.endsWith('$deltatoken=D1'), true);
  assert.match(s.log[0].url, /\$select=subject,receivedDateTime,categories/);
  assert.equal(s.log[0].headers.prefer, 'odata.maxpagesize=25');
  const r2 = await c.mailDelta(r1.deltaLink);
  assert.deepEqual(r2.items.map((m) => m.id), ['m2']);
  assert.deepEqual(r2.removedIds, ['m1']);
  // category watching is client-side because delta supports only a receivedDateTime filter
  assert.deepEqual(r2.items.filter((m) => m.categories?.includes('SaveSphere')).map((m) => m.id), ['m2']);
  await s.close();
});

test('delta 410 Gone and syncStateNotFound both signal a full resync', async () => {
  for (const [status, body] of [[410, {}], [400, { error: { code: 'syncStateNotFound', message: 'gone' } }]]) {
    const s = await fake((req, res) => send(res, status, body));
    const { c } = client(s.base);
    const r = await c.mailDelta('/me/mailFolders/inbox/messages/delta?$deltatoken=OLD');
    assert.equal(r.resync, true); assert.equal(r.deltaLink, null);
    await s.close();
  }
});

test('other delta errors throw', async () => {
  const s = await fake((req, res) => send(res, 403, { error: { code: 'ErrorAccessDenied', message: 'no' } }));
  const { c } = client(s.base);
  await assert.rejects(c.mailDelta('/me/mailFolders/inbox/messages/delta'), (e) => e.code === 'ErrorAccessDenied');
  await s.close();
});

test('category list query escapes quotes', async () => {
  const s = await fake((req, res) => send(res, 200, { value: [] }));
  const { c } = client(s.base);
  await c.listMessagesByCategory("it's");
  assert.match(decodeURIComponent(s.log[0].url), /categories\/any\(c:c eq 'it''s'\)/);
  await s.close();
});

test('OneNote: page HTML, resource extraction prefers data-fullres-src, onenote.com resource URLs are re-pointed at Graph', async () => {
  const html = '<html><body><p>hi</p><img src="https://www.onenote.com/api/v1.0/me/notes/resources/IMG1/$value" data-fullres-src="https://www.onenote.com/api/v1.0/resources/IMG1/$value" data-fullres-src-type="image/png" /><object data="https://www.onenote.com/api/v1.0/me/notes/resources/FILE1/$value" type="application/pdf"></object><img src="https://graph.microsoft.com/v1.0/me/onenote/resources/IMG2/$value"></body></html>';
  const s = await fake((req, res) => {
    if (req.url.startsWith('/v1.0/me/onenote/pages/P1/content')) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(html); }
    if (req.url === '/v1.0/me/onenote/resources/IMG1/$value') { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(Buffer.from([1, 2, 3])); }
    return send(res, 404, { error: { code: 'ResourceNotFound', message: req.url } });
  });
  const { c } = client(s.base);
  const got = await c.getPageHtml('P1', { includeInk: true });
  assert.match(s.log[0].url, /includeinkML=true/);
  const res = extractOneNoteResources(got);
  assert.deepEqual(res.map((r) => [r.kind, r.fullRes, r.mimeType ?? null]), [['image', true, 'image/png'], ['image', false, null], ['file', true, null]]);
  const r = await c.getResource(res[0].url);
  assert.deepEqual([...r.bytes], [1, 2, 3]); assert.equal(r.contentType, 'image/png');
  assert.ok(s.log.every((l) => l.headers.host.startsWith('127.0.0.1')), 'token only ever went to the fake Graph');
  await s.close();
});

test('Teams self-chat: ok when 48:notes resolves, unavailable (with status/code) otherwise, never throws', async () => {
  const ok = await fake((req, res) => send(res, 200, { id: '48:notes', chatType: 'unknownFutureValue' }));
  assert.equal((await client(ok.base).c.getSelfChat()).state, 'ok');
  assert.equal(ok.log[0].url, '/v1.0/me/chats/48:notes');
  await ok.close();
  for (const [status, code] of [[404, 'NotFound'], [400, 'BadRequest'], [403, 'Forbidden']]) {
    const s = await fake((req, res) => send(res, status, { error: { code, message: 'Notes is not flighted' } }));
    assert.deepEqual(await client(s.base).c.getSelfChat(), { state: 'unavailable', status, code });
    await s.close();
  }
});

test('chat messages: newest-first with filter and orderby on the same property', async () => {
  const s = await fake((req, res) => send(res, 200, { value: [{ id: 'c1', createdDateTime: '2026-12-07T09:00:00Z' }] }));
  const { c } = client(s.base);
  const m = await c.listChatMessagesSince('48:notes', '2026-12-01T00:00:00Z');
  assert.equal(m.length, 1);
  const u = new URL(s.log[0].url, 'http://x');
  assert.equal(u.searchParams.get('$orderby'), 'lastModifiedDateTime desc');
  assert.equal(u.searchParams.get('$filter'), 'lastModifiedDateTime gt 2026-12-01T00:00:00Z');
  await s.close();
});

test('graph-live-check runs every probe against a fake Graph and reports PASS/FAIL per read without leaking bodies', async () => {
  const { runChecks } = await import('../src/graph-live-check.mjs');
  const s = await fake((req, res) => {
    const u = req.url;
    if (u.startsWith('/v1.0/me?')) return send(res, 200, { userPrincipalName: 'x@example.org' });
    if (u === '/v1.0/me/onenote/notebooks') return send(res, 200, { value: [{ id: 'nb', displayName: 'N' }] });
    if (u.startsWith('/v1.0/me/onenote/notebooks/nb/sections')) return send(res, 200, { value: [{ id: 'sec', displayName: 'S' }] });
    if (u.startsWith('/v1.0/me/onenote/sections/sec/pages')) return send(res, 200, { value: [{ id: 'pg', title: 'P' }] });
    if (u.startsWith('/v1.0/me/onenote/pages/pg/content')) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<p>secret body</p><img src="https://graph.microsoft.com/v1.0/me/onenote/resources/R/$value">'); }
    if (u.includes('/messages/delta')) return send(res, 200, { value: [{ id: 'm' }], '@odata.deltaLink': `${s.base}/x?$deltatoken=1` });
    if (u.startsWith('/v1.0/me/chats?')) return send(res, 403, { error: { code: 'Forbidden', message: 'personal account' } });
    return send(res, 404, { error: { code: 'NotFound', message: 'x' } });
  });
  const rows = await runChecks(client(s.base).c);
  const by = Object.fromEntries(rows.map((r) => [r.check.split(':')[0] + ':' + r.check.split(':')[1], r.result]));
  assert.equal(rows.filter((r) => r.result === 'PASS').length, 5);
  assert.equal(rows.find((r) => r.check.includes('self-chat 48:notes')).detail, 'HTTP 404 NotFound');
  assert.equal(rows.find((r) => r.check.includes('/me/chats?')).detail, 'HTTP 403 Forbidden');
  assert.ok(!JSON.stringify(rows).includes('secret body'));
  await s.close();
});
